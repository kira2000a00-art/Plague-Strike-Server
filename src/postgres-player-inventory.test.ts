import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

test(
  "player inventory migration enforces ownership, provider identity, state and idempotency constraints",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_inventory_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 2,
      options: "-c search_path=" + schema,
    });

    try {
      await admin.query('CREATE SCHEMA "' + schema + '"');
      await pool.query(
        "CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
      );
      const catalogMigration = await readFile(
        new URL("../migrations/046_cosmetic_definitions.sql", import.meta.url),
        "utf8",
      );
      const inventoryMigration = await readFile(
        new URL("../migrations/047_player_inventory_ownership.sql", import.meta.url),
        "utf8",
      );
      const operationsMigration = await readFile(
        new URL("../migrations/048_player_inventory_operations.sql", import.meta.url),
        "utf8",
      );
      const appendOnlyMigration = await readFile(
        new URL("../migrations/049_player_inventory_append_only_ledgers.sql", import.meta.url),
        "utf8",
      );
      await pool.query(catalogMigration);
      await pool.query(inventoryMigration);
      await pool.query(inventoryMigration);
      await pool.query(operationsMigration);
      await pool.query(appendOnlyMigration);
      const steamUnlinkGuardMigration = await readFile(
        new URL("../migrations/057_steam_inventory_unlink_guard.sql", import.meta.url),
        "utf8",
      );
      const quotedSchema = '"' + schema.replaceAll('"', '""') + '"';
      await pool.query(
        steamUnlinkGuardMigration
          .replaceAll("public.", quotedSchema + ".")
          .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema),
      );
      const eventVersionMigration = await readFile(
        new URL("../migrations/058_inventory_event_versioning.sql", import.meta.url),
        "utf8",
      );
      await pool.query(
        eventVersionMigration
          .replaceAll("public.", quotedSchema + ".")
          .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema),
      );
      const insertAuthorityMigration = await readFile(
        new URL("../migrations/059_restrict_inventory_worker_insert_authority.sql", import.meta.url),
        "utf8",
      );
      await pool.query(insertAuthorityMigration.replaceAll("public.", quotedSchema + "."));
      const steamLifecycleMigration = await readFile(
        new URL("../migrations/061_restrict_steam_inventory_lifecycle_mutation.sql", import.meta.url),
        "utf8",
      );
      await pool.query(
        steamLifecycleMigration
          .replaceAll("public.", quotedSchema + ".")
          .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema),
      );
      await pool.query(
        "CREATE TABLE account_platform_identities (" +
        "provider TEXT NOT NULL, provider_subject TEXT NOT NULL, account_id TEXT NOT NULL " +
        "REFERENCES accounts(account_id), PRIMARY KEY(provider, provider_subject), UNIQUE(account_id, provider))",
      );
      const steamIdentityGuardMigration = await readFile(
        new URL("../migrations/062_guard_steam_identity_delete_with_inventory.sql", import.meta.url),
        "utf8",
      );
      await pool.query(
        steamIdentityGuardMigration
          .replaceAll("public.", quotedSchema + ".")
          .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema),
      );
      await pool.query("INSERT INTO accounts (account_id) VALUES ('account-a'), ('account-b'), ('account-c'), ('account-d')");
      await pool.query(
        "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
        "VALUES ('outfit_alpha', 'character_outfit', 'Alpha Outfit', 'outfits/alpha')",
      );
      const legacySteamItemId = randomUUID();
      await pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
        "VALUES ($1, 'account-a', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-legacy', 'steam-def-20', 'steam-sync:legacy')",
        [legacySteamItemId],
      );

      const steamInventoryIdentityMigration = await readFile(
        new URL("../migrations/063_require_steam_identity_for_provider_inventory.sql", import.meta.url),
        "utf8",
      );
      await pool.query(
        steamInventoryIdentityMigration
          .replaceAll("public.", quotedSchema + ".")
          .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema),
      );
      const secureInventoryTriggersMigration = await readFile(
        new URL("../migrations/064_secure_inventory_integrity_trigger_functions.sql", import.meta.url),
        "utf8",
      );
      await pool.query(
        secureInventoryTriggersMigration
          .replaceAll("public.", quotedSchema + ".")
          .replace("SET search_path TO pg_catalog, public", "SET search_path TO pg_catalog, " + quotedSchema),
      );
      const validateSteamInventoryIdentityMigration = await readFile(
        new URL("../migrations/065_validate_steam_inventory_identity_links.sql", import.meta.url),
        "utf8",
      );
      const validateSteamInventoryIdentitySql = validateSteamInventoryIdentityMigration.replaceAll(
        "public.", quotedSchema + ".",
      );
      await assert.rejects(
        pool.query(validateSteamInventoryIdentitySql),
        /Cannot continue: Steam-authoritative inventory exists without a linked Steam identity/,
      );
      await pool.query("DELETE FROM player_inventory_items WHERE item_instance_id = $1", [legacySteamItemId]);
      await pool.query(validateSteamInventoryIdentitySql);

      const pszItemId = randomUUID();
      await pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, origin, grant_idempotency_key) " +
        "VALUES ($1, 'account-a', 'outfit_alpha', 'reward', 'reward:mission-01:account-a:item-01')",
        [pszItemId],
      );
      await pool.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, to_state) " +
        "VALUES ($1, $2, 'account-a', 'granted', 'system', 'mission_reward', 'event:grant:01', 1, 'available')",
        [randomUUID(), pszItemId],
      );

      await pool.query(
        "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
        "VALUES ('steam', '76561198000000001', 'account-a'), ('steam', '76561198000000002', 'account-b'), " +
        "('steam', '76561198000000003', 'account-c'), ('steam', '76561198000000004', 'account-d')",
      );
      const steamItemId = randomUUID();
      await pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
        "VALUES ($1, 'account-a', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-100', 'steam-def-20', 'steam-sync:100')",
        [steamItemId],
      );
      await assert.rejects(
        pool.query(
          "DELETE FROM account_platform_identities WHERE provider = 'steam' AND provider_subject = '76561198000000001'",
        ),
        { code: "55000" },
      );
      const emptyAccountIdentityDelete = await pool.query(
        "DELETE FROM account_platform_identities WHERE provider = 'steam' AND provider_subject = '76561198000000002'",
      );
      assert.equal(emptyAccountIdentityDelete.rowCount, 1);
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
          "VALUES ($1, 'account-b', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-unlinked', 'steam-def-20', 'steam-sync:unlinked')",
          [randomUUID()],
        ),
        { code: "23514" },
      );

      // Import wins the account-row lock first: unlink must wait, then observe the new item.
      const importFirstClient = await pool.connect();
      const unlinkWaitClient = await pool.connect();
      try {
        await importFirstClient.query("BEGIN");
        await importFirstClient.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
          "VALUES ($1, 'account-c', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-race-c', 'steam-def-20', 'steam-sync:race-c')",
          [randomUUID()],
        );
        await unlinkWaitClient.query("BEGIN");
        const unlinkAfterImport = assert.rejects(
          unlinkWaitClient.query(
            "DELETE FROM account_platform_identities WHERE provider = 'steam' AND provider_subject = '76561198000000003'",
          ),
          { code: "55000" },
        );
        await importFirstClient.query("COMMIT");
        await unlinkAfterImport;
        await unlinkWaitClient.query("ROLLBACK").catch(() => undefined);
      } finally {
        importFirstClient.release();
        unlinkWaitClient.release();
      }

      // Unlink wins the account-row lock first: a later provider import must fail closed.
      const unlinkFirstClient = await pool.connect();
      const importWaitClient = await pool.connect();
      try {
        await unlinkFirstClient.query("BEGIN");
        await unlinkFirstClient.query(
          "DELETE FROM account_platform_identities WHERE provider = 'steam' AND provider_subject = '76561198000000004'",
        );
        await importWaitClient.query("BEGIN");
        const importAfterUnlink = assert.rejects(
          importWaitClient.query(
            "INSERT INTO player_inventory_items " +
            "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
            "VALUES ($1, 'account-d', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-race-d', 'steam-def-20', 'steam-sync:race-d')",
            [randomUUID()],
          ),
          { code: "23514" },
        );
        await unlinkFirstClient.query("COMMIT");
        await importAfterUnlink;
        await importWaitClient.query("ROLLBACK").catch(() => undefined);
      } finally {
        unlinkFirstClient.release();
        importWaitClient.release();
      }

      const steamGuard = await pool.query(
        "SELECT " + quotedSchema + ".psz_account_has_steam_inventory($1) AS has_inventory",
        ["account-a"],
      );
      const emptySteamGuard = await pool.query(
        "SELECT " + quotedSchema + ".psz_account_has_steam_inventory($1) AS has_inventory",
        ["account-b"],
      );
      assert.equal(steamGuard.rows[0]?.has_inventory, true);
      assert.equal(emptySteamGuard.rows[0]?.has_inventory, false);
      for (const mutation of [
        "UPDATE player_inventory_items SET state = 'locked' WHERE item_instance_id = $1",
        "UPDATE player_inventory_items SET version = version + 1 WHERE item_instance_id = $1",
        "UPDATE player_inventory_items SET updated_at = updated_at + INTERVAL '1 second' WHERE item_instance_id = $1",
      ]) {
        await assert.rejects(pool.query(mutation, [steamItemId]), { code: "55000" });
      }

      const inventory = await pool.query(
        "SELECT item_instance_id, ownership_authority, state, version FROM player_inventory_items WHERE account_id = 'account-a' ORDER BY ownership_authority",
      );
      assert.deepEqual(inventory.rows, [
        { item_instance_id: pszItemId, ownership_authority: "psz", state: "available", version: "1" },
        { item_instance_id: steamItemId, ownership_authority: "steam", state: "available", version: "1" },
      ]);

      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'reward:mission-01:account-a:item-01')",
          [randomUUID()],
        ),
        { code: "23505" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
          "VALUES ($1, 'account-b', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-100', 'steam-def-20', 'steam-sync:101')",
          [randomUUID()],
        ),
        { code: "23505" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'steam-instance-invalid', 'steam-def-20', 'bad-authority-shape')",
          [randomUUID()],
        ),
        { code: "23514" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'missing-account', 'outfit_alpha', 'psz', 'reward', 'missing-account-key')",
          [randomUUID()],
        ),
        { code: "23503" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'missing-cosmetic', 'psz', 'reward', 'missing-cosmetic-key')",
          [randomUUID()],
        ),
        { code: "23503" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, from_state, to_state) " +
          "VALUES ($1, $2, 'account-a', 'locked', 'system', 'invalid_transition', 'event:bad-transition', 2, 'locked', 'available')",
          [randomUUID(), pszItemId],
        ),
        { code: "23514" },
      );
      const wrongOwnerItemId = randomUUID();
      await pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
        "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'reward:wrong-owner-check')",
        [wrongOwnerItemId],
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, from_state, to_state) " +
          "VALUES ($1, $2, 'account-b', 'locked', 'system', 'wrong_owner', 'event:wrong-owner', 2, 'available', 'locked')",
          [randomUUID(), wrongOwnerItemId],
        ),
        { code: "23503" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-a', 'granted', 'system', 'mission_reward', 'event:grant:duplicate', 1, 'available')",
          [randomUUID(), pszItemId],
        ),
        { code: "23505" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-a', 'granted', 'system', 'mission_reward', 'event:grant:01', 1, 'available')",
          [randomUUID(), pszItemId],
        ),
        { code: "23505" },
      );

      // Migration 064 must reject pre-existing Steam projections that were inserted before
      // migration 063 introduced the linked-identity trigger.
      const legacyOrphanItemId = randomUUID();
      await pool.query("ALTER TABLE player_inventory_items DISABLE TRIGGER player_inventory_items_require_steam_identity");
      await pool.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
        "VALUES ($1, 'account-b', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-legacy-orphan', 'steam-def-20', 'steam-sync:legacy-orphan')",
        [legacyOrphanItemId],
      );
      await pool.query("ALTER TABLE player_inventory_items ENABLE TRIGGER player_inventory_items_require_steam_identity");
      const legacyIdentityValidation = await readFile(
        new URL("../migrations/065_validate_existing_steam_inventory_identity.sql", import.meta.url),
        "utf8",
      );
      await assert.rejects(
        pool.query(legacyIdentityValidation.replaceAll("public.", quotedSchema + ".")),
        /Steam-authoritative inventory exists without a linked Steam identity/,
      );
      await pool.query("DELETE FROM player_inventory_items WHERE item_instance_id = $1", [legacyOrphanItemId]);
      await pool.query(legacyIdentityValidation.replaceAll("public.", quotedSchema + "."));
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
