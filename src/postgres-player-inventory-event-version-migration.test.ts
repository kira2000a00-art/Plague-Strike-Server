import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

async function applyMigration(pool: Pool, schema: string, name: string): Promise<void> {
  let sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
  if (["079_inventory_catalog_activation_lock.sql",
       "080_player_inventory_state_event_guard.sql",
       "083_player_inventory_transition_cardinality.sql",
       "084_player_inventory_identity_immutability.sql",
       "086_steam_inventory_unlink_guard.sql",
       "087_inventory_event_versioning.sql"].includes(name)) {
    const quotedSchema = '"' + schema.replaceAll('"', '""') + '"';
    sql = sql
      .replaceAll("public.", quotedSchema + ".")
      .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema);
  }
  await pool.query(sql);
}

async function createSchema(admin: Pool, prefix: string) {
  const schema = prefix + randomUUID().replaceAll("-", "");
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 3,
    options: "-c search_path=" + schema,
  });
  await pool.query(
    "CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
  );
  for (const migration of [
    "075_cosmetic_definitions.sql",
    "076_player_inventory_ownership.sql",
    "077_player_inventory_operations.sql",
    "078_player_inventory_append_only_ledgers.sql",
    "079_inventory_catalog_activation_lock.sql",
    "080_player_inventory_state_event_guard.sql",
    "083_player_inventory_transition_cardinality.sql",
    "084_player_inventory_identity_immutability.sql",
    "086_steam_inventory_unlink_guard.sql",
  ]) {
    await applyMigration(pool, schema, migration);
  }
  await pool.query("INSERT INTO accounts (account_id) VALUES ('account-a')");
  await pool.query(
    "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
    "VALUES ('outfit_alpha', 'character_outfit', 'Alpha Outfit', 'outfits/alpha')",
  );
  return { schema, pool };
}

test("inventory event-version migration reconstructs valid history and rejects orphan timestamp poisoning",
  { skip: !databaseUrl }, async () => {
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    const valid = await createSchema(admin, "psz_event_version_valid_");
    const orphan = await createSchema(admin, "psz_event_version_orphan_");
    try {
      const itemId = randomUUID();
      await valid.pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
        "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'history:valid:grant')",
        [itemId],
      );
      await valid.pool.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, to_state) " +
        "VALUES ($1, $2, 'account-a', 'granted', 'system', 'history_grant', 'history:valid:grant', 'available')",
        [randomUUID(), itemId],
      );

      for (const transition of [
        { from: "available", to: "locked", event: "locked" },
        { from: "locked", to: "available", event: "unlocked" },
        { from: "available", to: "locked", event: "locked" },
      ]) {
        const client = await valid.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "UPDATE player_inventory_items SET state = $2, version = version + 1, updated_at = clock_timestamp() " +
            "WHERE item_instance_id = $1 AND state = $3",
            [itemId, transition.to, transition.from],
          );
          await client.query(
            "INSERT INTO player_inventory_events " +
            "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, from_state, to_state) " +
            "VALUES ($1, $2, 'account-a', $3, 'system', 'history_transition', $4, $5, $6)",
            [randomUUID(), itemId, transition.event, "history:valid:" + randomUUID(), transition.from, transition.to],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      }

      await applyMigration(valid.pool, valid.schema, "087_inventory_event_versioning.sql");
      const versions = await valid.pool.query(
        "SELECT item_version FROM player_inventory_events WHERE item_instance_id = $1 ORDER BY item_version",
        [itemId],
      );
      assert.deepEqual(versions.rows, [
        { item_version: "1" },
        { item_version: "2" },
        { item_version: "3" },
        { item_version: "4" },
      ]);
      await assert.rejects(
        valid.pool.query(
          "UPDATE player_inventory_events SET reason_code = 'attempted_mutation' WHERE item_instance_id = $1",
          [itemId],
        ),
        { code: "55000" },
      );

      const orphanItemId = randomUUID();
      await orphan.pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
        "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'history:orphan:grant')",
        [orphanItemId],
      );
      await orphan.pool.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, to_state) " +
        "VALUES ($1, $2, 'account-a', 'granted', 'system', 'history_grant', 'history:orphan:grant', 'available')",
        [randomUUID(), orphanItemId],
      );
      await orphan.pool.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, from_state, to_state, occurred_at) " +
        "VALUES ($1, $2, 'account-a', 'locked', 'system', 'orphan_event', 'history:orphan:future', 'available', 'locked', '2099-01-01T00:00:00Z')",
        [randomUUID(), orphanItemId],
      );

      await assert.rejects(
        applyMigration(orphan.pool, orphan.schema, "087_inventory_event_versioning.sql"),
        /event count does not match item version/,
      );
      const unchanged = await orphan.pool.query(
        "SELECT column_name FROM information_schema.columns " +
        "WHERE table_schema = $1 AND table_name = 'player_inventory_events' AND column_name = 'item_version'",
        [orphan.schema],
      );
      assert.equal(unchanged.rowCount, 0);
    } finally {
      await valid.pool.end();
      await orphan.pool.end();
      await admin.query('DROP SCHEMA "' + valid.schema + '" CASCADE');
      await admin.query('DROP SCHEMA "' + orphan.schema + '" CASCADE');
      await admin.end();
    }
  });
