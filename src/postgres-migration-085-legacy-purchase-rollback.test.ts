import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

async function createSchema(admin: Pool, prefix: string): Promise<string> {
  const schema = prefix + randomUUID().replaceAll("-", "");
  await admin.query('CREATE SCHEMA "' + schema + '"');
  await admin.query(
    'CREATE TABLE "' + schema + '".player_inventory_items (' +
      "item_instance_id UUID PRIMARY KEY, origin TEXT NOT NULL)",
  );
  await admin.query(
    'CREATE TABLE "' + schema + '".schema_migrations (' +
      "version TEXT PRIMARY KEY, name TEXT NOT NULL, checksum CHAR(64) NOT NULL)",
  );
  return schema;
}

async function migrationSql(schema: string): Promise<string> {
  const sql = await readFile(
    new URL("../migrations/085_disable_unverified_purchase_inventory_grants.sql", import.meta.url),
    "utf8",
  );
  const quotedSchema = '"' + schema.replaceAll('"', '""') + '"';
  return sql.replaceAll("public.", quotedSchema + ".");
}

test(
  "migration 085 rolls back completely when legacy purchase-origin inventory exists",
  { skip: !databaseUrl },
  async () => {
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    let legacySchema: string | undefined;
    let cleanSchema: string | undefined;
    try {
      legacySchema = await createSchema(admin, "psz_m085_legacy_");
      cleanSchema = await createSchema(admin, "psz_m085_clean_");

      const legacyClient = await admin.connect();
      try {
        const legacyItemId = randomUUID();
        await legacyClient.query(
          'INSERT INTO "' + legacySchema + '".player_inventory_items (item_instance_id, origin) VALUES ($1, $2)',
          [legacyItemId, "purchase"],
        );
        await legacyClient.query("BEGIN");
        await assert.rejects(
          legacyClient.query(await migrationSql(legacySchema)),
          { code: "23514" },
        );
        await legacyClient.query("ROLLBACK");

        const legacyRows = await legacyClient.query(
          'SELECT item_instance_id, origin FROM "' + legacySchema + '".player_inventory_items WHERE item_instance_id = $1',
          [legacyItemId],
        );
        assert.deepEqual(legacyRows.rows, [{ item_instance_id: legacyItemId, origin: "purchase" }]);
        const legacyConstraint = await legacyClient.query(
          "SELECT 1 FROM pg_constraint WHERE conname = $1 AND connamespace = $2::regnamespace",
          ["player_inventory_items_purchase_origin_disabled", legacySchema],
        );
        assert.equal(legacyConstraint.rowCount, 0);
        const legacyLedger = await legacyClient.query(
          'SELECT version FROM "' + legacySchema + '".schema_migrations WHERE version = $1',
          ["085"],
        );
        assert.equal(legacyLedger.rowCount, 0);
      } finally {
        legacyClient.release();
      }

      const cleanClient = await admin.connect();
      try {
        await cleanClient.query("BEGIN");
        await cleanClient.query(await migrationSql(cleanSchema));
        await cleanClient.query(
          'INSERT INTO "' + cleanSchema + '".schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          ["085", "056_disable_unverified_purchase_inventory_grants.sql", "0".repeat(64)],
        );
        await cleanClient.query("COMMIT");
        await assert.rejects(
          cleanClient.query(
            'INSERT INTO "' + cleanSchema + '".player_inventory_items (item_instance_id, origin) VALUES ($1, $2)',
            [randomUUID(), "purchase"],
          ),
          { code: "23514" },
        );
        const cleanLedger = await cleanClient.query(
          'SELECT version FROM "' + cleanSchema + '".schema_migrations WHERE version = $1',
          ["085"],
        );
        assert.equal(cleanLedger.rowCount, 1);
      } catch (error) {
        await cleanClient.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        cleanClient.release();
      }
    } finally {
      if (legacySchema) await admin.query('DROP SCHEMA "' + legacySchema + '" CASCADE');
      if (cleanSchema) await admin.query('DROP SCHEMA "' + cleanSchema + '" CASCADE');
      await admin.end();
    }
  },
);
