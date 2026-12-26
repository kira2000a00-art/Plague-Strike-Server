import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export interface SqlMigration {
  version: string;
  name: string;
  sql: string;
}

export type MigrationMode = "status" | "plan" | "up";

export interface MigrationStatus {
  version: string;
  name: string;
  checksum: string;
  state: "pending" | "applied" | "changed";
  appliedAt?: Date;
}

function checksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

function validateMigrations(migrations: SqlMigration[]): void {
  const seen = new Set<string>();
  for (const migration of migrations) {
    if (!/^\d{3,}_[a-z0-9_]+\.sql$/.test(migration.name) ||
        migration.version !== migration.name.slice(0, migration.name.indexOf("_")) ||
        migration.version !== BigInt(migration.version).toString().padStart(3, "0") ||
        !migration.sql.trim()) {
      throw new Error(\`Invalid migration descriptor: \${migration.name}\`);
    }
    if (seen.has(migration.version)) throw new Error(\`Duplicate migration version: \${migration.version}\`);
    seen.add(migration.version);
  }
  migrations.sort((a, b) => {
    const left = BigInt(a.version);
    const right = BigInt(b.version);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function assertNoOutOfOrderPending(
  migrations: SqlMigration[],
  applied: Map<string, { name: string; checksum: string; appliedAt: Date }>,
): void {
  let maxAppliedVersion = -1n;
  for (const version of applied.keys()) {
    const numericVersion = BigInt(version);
    if (numericVersion > maxAppliedVersion) maxAppliedVersion = numericVersion;
  }
  if (maxAppliedVersion < 0n) return;

  const pendingEarlierMigration = migrations.find(migration =>
    !applied.has(migration.version) && BigInt(migration.version) < maxAppliedVersion,
  );
  if (pendingEarlierMigration) {
    const latestApplied = maxAppliedVersion.toString().padStart(3, "0");
    throw new Error(
      \`Pending migration \${pendingEarlierMigration.name} is older than already-applied migration \${latestApplied}; refusing to apply migrations out of order.\`,
    );
  }
}

async function hasUntrackedPublicRelations(client: PoolClient): Promise<boolean> {
  const result = await client.query<{ present: boolean }>(\`
    SELECT EXISTS (
      SELECT 1
        FROM pg_class AS relation
        JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'public'
         AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
         AND relation.relname <> 'schema_migrations'
    ) AS present
  \`);
  return result.rows[0]?.present === true;
}

async function assertTrackedSchemaOrEmpty(client: PoolClient, applied: ReadonlyMap<string, unknown>): Promise<void> {
  if (applied.size === 0 && await hasUntrackedPublicRelations(client)) {
    throw new Error(
      "Untracked public schema detected: application relations exist but schema_migrations has no recorded baseline. " +
      "Refusing to report all migrations pending or apply them. Establish and verify a migration baseline first.",
    );
  }
}

async function readApplied(client: PoolClient): Promise<Map<string, { name: string; checksum: string; appliedAt: Date }>> {
  const exists = await client.query<{ present: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
  );
  if (!exists.rows[0]?.present) return new Map();
  const result = await client.query<{ version: string; name: string; checksum: string; applied_at: Date }>(
    "SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version",
  );
  return new Map(result.rows.map(row => [row.version, {
    name: row.name, checksum: row.checksum, appliedAt: row.applied_at,
  }]));
}

export async function inspectMigrations(pool: Pool, migrations: SqlMigration[]): Promise<MigrationStatus[]> {
  validateMigrations(migrations);
  const client = await pool.connect();
  try {
    const applied = await readApplied(client);
    await assertTrackedSchemaOrEmpty(client, applied);
    for (const version of applied.keys()) {
      if (!migrations.some(migration => migration.version === version)) {
        throw new Error(\`Database contains unknown migration version \${version}; refusing to continue.\`);
      }
    }
    assertNoOutOfOrderPending(migrations, applied);
    return migrations.map(migration => {
      const current = checksum(migration.sql);
      const record = applied.get(migration.version);
      if (!record) return { version: migration.version, name: migration.name, checksum: current, state: "pending" };
      if (record.name !== migration.name || record.checksum !== current) {
        return { version: migration.version, name: migration.name, checksum: current, state: "changed", appliedAt: record.appliedAt };
      }
      return { version: migration.version, name: migration.name, checksum: current, state: "applied", appliedAt: record.appliedAt };
    });
  } finally {
    client.release();
  }
}

export async function runMigrations(
  pool: Pool,
  migrations: SqlMigration[],
  mode: MigrationMode,
): Promise<MigrationStatus[]> {
  validateMigrations(migrations);
  if (mode !== "up") return inspectMigrations(pool, migrations);

  const client = await pool.connect();
  let locked = false;
  let releaseError: Error | undefined;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('plague-strike-schema-migrations'))");
    locked = true;
    const trackingTable = await client.query<{ present: boolean }>(
      "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
    );
    if (!trackingTable.rows[0]?.present && await hasUntrackedPublicRelations(client)) {
      throw new Error(
        "Untracked public schema detected: application relations exist but schema_migrations has no recorded baseline. " +
        "Refusing to report all migrations pending or apply them. Establish and verify a migration baseline first.",
      );
    }
    await client.query(\`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum CHAR(64) NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    )\`);

    const applied = await readApplied(client);
    await assertTrackedSchemaOrEmpty(client, applied);
    for (const version of applied.keys()) {
      if (!migrations.some(migration => migration.version === version)) {
        throw new Error(\`Database contains unknown migration version \${version}; refusing to continue.\`);
      }
    }
    assertNoOutOfOrderPending(migrations, applied);
    // Validate the entire applied history before executing any pending migration.
    for (const migration of migrations) {
      const record = applied.get(migration.version);
      if (record && (record.name !== migration.name || record.checksum !== checksum(migration.sql))) {
        throw new Error(\`Applied migration \${migration.name} has changed; refusing to modify database history.\`);
      }
    }

    for (const migration of migrations) {
      const digest = checksum(migration.sql);
      const record = applied.get(migration.version);
      if (record) continue;

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
          [migration.version, migration.name, digest],
        );
        await client.query("COMMIT");
      } catch (error) {
        const migrationMessage = error instanceof Error ? error.message : String(error);
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error(String(rollbackError));
          const rollbackMessage = rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError);
          throw new Error(
            \`Migration \${migration.name} failed: \${migrationMessage}; rollback failed: \${rollbackMessage}\`,
            { cause: error },
          );
        }
        throw new Error(\`Migration \${migration.name} failed: \${migrationMessage}\`, { cause: error });
      }
      applied.set(migration.version, { name: migration.name, checksum: digest, appliedAt: new Date() });
    }
  } finally {
    if (locked) {
      try {
        await client.query("SELECT pg_advisory_unlock(hashtext('plague-strike-schema-migrations'))");
      } catch (unlockError) {
        releaseError ??= unlockError instanceof Error ? unlockError : new Error(String(unlockError));
      }
    }
    client.release(releaseError);
  }
  return inspectMigrations(pool, migrations);
}
