import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresPlayerInventoryStore } from "./postgres-player-inventory-store.js";

const databaseUrl = process.env.DATABASE_URL;

for (const operation of ["grant", "revoke"] as const) {
  test("inventory " + operation + " destroys a connection when rollback fails", async () => {
    const originalError = new Error("simulated inventory query failure");
    const rollbackError = new Error("simulated rollback failure");
    let releasedWith: Error | undefined;
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN") return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO player_inventory_operations")) throw originalError;
        if (sql === "ROLLBACK") throw rollbackError;
        throw new Error("Unexpected SQL in rollback-failure test: " + sql);
      },
      release(error?: Error) {
        releasedWith = error;
      },
    };
    const pool = { async connect() { return client; } } as unknown as Pool;
    const store = new PostgresPlayerInventoryStore(pool);
    if (operation === "grant") {
      await assert.rejects(
        store.grant({
          idempotencyKey: "test:rollback:grant",
          accountId: "account-a",
          cosmeticId: "outfit_alpha",
          origin: "reward",
          actorKind: "system",
          actorId: "rollback-test",
          reasonCode: "rollback_test",
        }),
        error => error === originalError,
      );
    } else {
      await assert.rejects(
        store.revoke({
          idempotencyKey: "test:rollback:revoke",
          itemInstanceId: "123e4567-e89b-42d3-a456-426614174000",
          accountId: "account-a",
          actorKind: "admin",
          actorId: "rollback-test",
          reasonCode: "rollback_test",
        }),
        error => error === originalError,
      );
    }
    assert.equal(releasedWith, rollbackError);
  });
}

test(
  "trusted inventory store grants and revokes atomically with exact-payload idempotency",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_inventory_store_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });
    const store = new PostgresPlayerInventoryStore(pool);
    try {
      await admin.query('CREATE SCHEMA "' + schema + '"');
      await pool.query(
        "CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
      );
      for (const migration of [
        "046_cosmetic_definitions.sql",
        "047_player_inventory_ownership.sql",
        "048_player_inventory_operations.sql",
        "049_player_inventory_append_only_ledgers.sql",
        "050_inventory_catalog_activation_lock.sql",
        "051_player_inventory_state_event_guard.sql",
        "052_player_inventory_grant_consistency.sql",
        "053_player_inventory_payload_consistency.sql",
        "054_player_inventory_transition_cardinality.sql",
        "055_player_inventory_identity_immutability.sql",
        "056_disable_unverified_purchase_inventory_grants.sql",
        "057_steam_inventory_unlink_guard.sql",
        "058_inventory_event_versioning.sql",
        "059_restrict_inventory_worker_insert_authority.sql",
        "060_lock_active_cosmetic_category.sql",
        "061_restrict_steam_inventory_lifecycle_mutation.sql",
        "064_secure_inventory_integrity_trigger_functions.sql",
      ]) {
        let migrationSql = await readFile(new URL("../migrations/" + migration, import.meta.url), "utf8");
        if (migration === "050_inventory_catalog_activation_lock.sql" ||
            migration === "051_player_inventory_state_event_guard.sql" ||
            migration === "052_player_inventory_grant_consistency.sql" ||
            migration === "053_player_inventory_payload_consistency.sql" ||
            migration === "054_player_inventory_transition_cardinality.sql" ||
            migration === "055_player_inventory_identity_immutability.sql" ||
            migration === "056_disable_unverified_purchase_inventory_grants.sql" ||
            migration === "057_steam_inventory_unlink_guard.sql" ||
            migration === "058_inventory_event_versioning.sql" ||
            migration === "059_restrict_inventory_worker_insert_authority.sql" ||
            migration === "060_lock_active_cosmetic_category.sql" ||
            migration === "061_restrict_steam_inventory_lifecycle_mutation.sql" ||
            migration === "064_secure_inventory_integrity_trigger_functions.sql") {
          const quotedSchema = '"' + schema.replaceAll('"', '""') + '"';
          migrationSql = migrationSql
            .replaceAll("public.", quotedSchema + ".")
            .replace("SET search_path = pg_catalog, public", "SET search_path = pg_catalog, " + quotedSchema)
            .replace("SET search_path TO pg_catalog, public", "SET search_path TO pg_catalog, " + quotedSchema);
        }
        await pool.query(migrationSql);
      }
      await pool.query("INSERT INTO accounts (account_id) VALUES ('account-a'), ('account-b')");
      await pool.query(
        "INSERT INTO cosmetic_categories (category_key, display_name) " +
        "VALUES ('ci_category_deactivation', 'CI Category Deactivation')",
      );
      await pool.query(
        "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key, is_active) " +
        "VALUES ('outfit_alpha', 'character_outfit', 'Alpha Outfit', 'outfits/alpha', TRUE), " +
        "('outfit_inactive', 'character_outfit', 'Inactive Outfit', 'outfits/inactive', FALSE), " +
        "('outfit_concurrent', 'character_outfit', 'Concurrent Outfit', 'outfits/concurrent', TRUE), " +
        "('outfit_grant_race', 'character_outfit', 'Grant Race Outfit', 'outfits/grant-race', TRUE), " +
        "('outfit_category_deactivate', 'ci_category_deactivation', 'Category Deactivation Outfit', 'outfits/category-deactivation', TRUE)",
      );

      // The inventory worker must serialize grants against concurrent catalog deactivation.
      const lockClient = await pool.connect();
      const deactivateClient = await pool.connect();
      try {
        await lockClient.query("BEGIN");
        const lockedDefinition = await lockClient.query<{ is_active: boolean }>(
          "SELECT psz_inventory_lock_active_cosmetic_definition('outfit_concurrent') AS is_active",
        );
        assert.equal(lockedDefinition.rows[0]?.is_active, true);

        await deactivateClient.query("BEGIN");
        await deactivateClient.query("SET LOCAL lock_timeout = '100ms'");
        await assert.rejects(
          deactivateClient.query(
            "UPDATE cosmetic_definitions SET is_active = FALSE WHERE cosmetic_id = 'outfit_concurrent'",
          ),
          { code: "55P03" },
        );
        await deactivateClient.query("ROLLBACK");
        await lockClient.query("COMMIT");

        await deactivateClient.query("BEGIN");
        await deactivateClient.query(
          "UPDATE cosmetic_definitions SET is_active = FALSE WHERE cosmetic_id = 'outfit_concurrent'",
        );
        await deactivateClient.query("COMMIT");
      } finally {
        await deactivateClient.query("ROLLBACK").catch(() => undefined);
        await lockClient.query("ROLLBACK").catch(() => undefined);
        deactivateClient.release();
        lockClient.release();
      }

      // Category deactivation must serialize with grants and disable every definition in that category.
      const categoryLockClient = await pool.connect();
      const categoryDeactivateClient = await pool.connect();
      try {
        await categoryLockClient.query("BEGIN");
        const categoryLock = await categoryLockClient.query<{ is_active: boolean }>(
          "SELECT psz_inventory_lock_active_cosmetic_definition('outfit_category_deactivate') AS is_active",
        );
        assert.equal(categoryLock.rows[0]?.is_active, true);

        await categoryDeactivateClient.query("BEGIN");
        await categoryDeactivateClient.query("SET LOCAL lock_timeout = '100ms'");
        await assert.rejects(
          categoryDeactivateClient.query(
            "UPDATE cosmetic_categories SET is_active = FALSE WHERE category_key = 'ci_category_deactivation'",
          ),
          { code: "55P03" },
        );
        await categoryDeactivateClient.query("ROLLBACK");
        await categoryLockClient.query("COMMIT");

        await categoryDeactivateClient.query("BEGIN");
        await categoryDeactivateClient.query(
          "UPDATE cosmetic_categories SET is_active = FALSE WHERE category_key = 'ci_category_deactivation'",
        );
        await categoryDeactivateClient.query("COMMIT");
      } finally {
        await categoryDeactivateClient.query("ROLLBACK").catch(() => undefined);
        await categoryLockClient.query("ROLLBACK").catch(() => undefined);
        categoryDeactivateClient.release();
        categoryLockClient.release();
      }
      assert.deepEqual(await store.grant({
        idempotencyKey: "ci:inactive-category-grant",
        accountId: "account-a",
        cosmeticId: "outfit_category_deactivate",
        origin: "reward",
        actorKind: "system",
        actorId: "ci-category-test",
        reasonCode: "category_inactive",
      }), { status: "inactive_definition" });

      // Exercise the real store grant while catalog deactivation races for the same row lock.
      let signalLockHeld!: () => void;
      let releaseGrant!: () => void;
      const lockHeld = new Promise<void>(resolve => { signalLockHeld = resolve; });
      const grantMayContinue = new Promise<void>(resolve => { releaseGrant = resolve; });
      const gatedPool = {
        async connect() {
          const client = await pool.connect();
          return new Proxy(client, {
            get(target, property) {
              if (property === "query") {
                return async (...args: Parameters<typeof target.query>) => {
                  const result = await target.query(...args);
                  const queryArg = (args as unknown[])[0];
                  const sql = typeof queryArg === "string" ? queryArg : (queryArg as { text?: string } | undefined)?.text;
                  if (sql?.includes("SELECT psz_inventory_lock_active_cosmetic_definition")) {
                    signalLockHeld();
                    await grantMayContinue;
                  }
                  return result;
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      } as unknown as Pool;
      const gatedStore = new PostgresPlayerInventoryStore(gatedPool);
      const raceGrantPromise = gatedStore.grant({
        idempotencyKey: "reward:catalog-race:account-a",
        accountId: "account-a",
        cosmeticId: "outfit_grant_race",
        origin: "reward",
        actorKind: "system",
        actorId: "race-test",
        reasonCode: "catalog_race_test",
      });
      await lockHeld;
      const raceDeactivateClient = await pool.connect();
      try {
        await raceDeactivateClient.query("BEGIN");
        await raceDeactivateClient.query("SET LOCAL lock_timeout = '100ms'");
        await assert.rejects(
          raceDeactivateClient.query(
            "UPDATE cosmetic_definitions SET is_active = FALSE WHERE cosmetic_id = 'outfit_grant_race'",
          ),
          { code: "55P03" },
        );
        await raceDeactivateClient.query("ROLLBACK");
      } finally {
        raceDeactivateClient.release();
        releaseGrant();
      }
      const raceGrant = await raceGrantPromise;
      assert.equal(raceGrant.status, "granted");
      await pool.query(
        "UPDATE cosmetic_definitions SET is_active = FALSE WHERE cosmetic_id = 'outfit_grant_race'",
      );
      assert.deepEqual(await store.grant({
        idempotencyKey: "reward:catalog-race-after-deactivation:account-a",
        accountId: "account-a",
        cosmeticId: "outfit_grant_race",
        origin: "reward",
        actorKind: "system",
        actorId: "race-test",
        reasonCode: "catalog_race_test",
      }), { status: "inactive_definition" });

      const grantKey = "reward:mission-01:account-a";
      const grantCommand = {
        idempotencyKey: grantKey,
        accountId: "account-a",
        cosmeticId: "outfit_alpha",
        origin: "reward" as const,
        actorKind: "system" as const,
        actorId: "mission-worker",
        reasonCode: "mission_reward",
      };
      const [firstGrant, concurrentGrant] = await Promise.all([
        store.grant(grantCommand),
        store.grant(grantCommand),
      ]);
      assert.ok(firstGrant.status === "granted" || firstGrant.status === "replayed");
      assert.ok(concurrentGrant.status === "granted" || concurrentGrant.status === "replayed");
      assert.equal(firstGrant.itemInstanceId, concurrentGrant.itemInstanceId);
      const itemId = firstGrant.itemInstanceId;

      // Issued ownership identity and provenance must never be rewritten.
      for (const statement of [
        "UPDATE player_inventory_items SET account_id = 'account-b' WHERE item_instance_id = $1",
        "UPDATE player_inventory_items SET cosmetic_id = 'outfit_inactive' WHERE item_instance_id = $1",
        "UPDATE player_inventory_items SET ownership_authority = 'steam', origin = 'steam_import', " +
          "provider_item_instance_id = 'provider-instance', provider_item_definition_id = 'provider-definition' " +
          "WHERE item_instance_id = $1",
        "UPDATE player_inventory_items SET origin = 'compensation' WHERE item_instance_id = $1",
        "UPDATE player_inventory_items SET grant_idempotency_key = 'tampered-key' WHERE item_instance_id = $1",
      ]) {
        await assert.rejects(pool.query(statement, [itemId]), { code: "55000" });
      }
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'purchase', 'fixture:unverified-purchase')",
          [randomUUID()],
        ),
        { code: "23514" },
      );
      await assert.rejects(
        pool.query(
          "UPDATE player_inventory_items SET version = version + 1 WHERE item_instance_id = $1",
          [itemId],
        ),
        { code: "55000" },
      );
      await assert.rejects(
        pool.query(
          "UPDATE player_inventory_items SET updated_at = clock_timestamp() WHERE item_instance_id = $1",
          [itemId],
        ),
        { code: "55000" },
      );

      const immutableIdentity = await pool.query(
        "SELECT account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key " +
        "FROM player_inventory_items WHERE item_instance_id = $1",
        [itemId],
      );
      assert.deepEqual(immutableIdentity.rows[0], {
        account_id: "account-a",
        cosmetic_id: "outfit_alpha",
        ownership_authority: "psz",
        origin: "reward",
        grant_idempotency_key: grantCommand.idempotencyKey,
      });

      const revokeRaceGrant = await store.grant({
        ...grantCommand,
        idempotencyKey: "reward:revoke-race:account-a",
      });
      assert.equal(revokeRaceGrant.status, "granted");
      const [revokeRaceA, revokeRaceB] = await Promise.all([
        store.revoke({
          idempotencyKey: "admin:revoke-race-a",
          itemInstanceId: revokeRaceGrant.itemInstanceId,
          accountId: "account-a",
          actorKind: "admin",
          actorId: "race-admin-a",
          reasonCode: "concurrent_revoke_test",
        }),
        store.revoke({
          idempotencyKey: "admin:revoke-race-b",
          itemInstanceId: revokeRaceGrant.itemInstanceId,
          accountId: "account-a",
          actorKind: "admin",
          actorId: "race-admin-b",
          reasonCode: "concurrent_revoke_test",
        }),
      ]);
      assert.deepEqual(
        [revokeRaceA.status, revokeRaceB.status].sort(),
        ["invalid_state", "revoked"],
      );
      const revokeRaceEvents = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_events " +
        "WHERE item_instance_id = $1 AND event_type = 'revoked'",
        [revokeRaceGrant.itemInstanceId],
      );
      assert.equal(revokeRaceEvents.rows[0]?.count, 1);

      const replay = await store.grant(grantCommand);
      assert.deepEqual(replay, { status: "replayed", itemInstanceId: itemId });
      assert.deepEqual(await store.grant({ ...grantCommand, accountId: "account-b" }), { status: "conflict" });
      assert.deepEqual(await store.grant({
        ...grantCommand,
        idempotencyKey: "reward:inactive",
        cosmeticId: "outfit_inactive",
      }), { status: "inactive_definition" });

      const grantRows = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_items WHERE grant_idempotency_key = $1",
        [grantKey],
      );
      const grantEvents = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_events WHERE item_instance_id = $1 AND event_type = 'granted'",
        [itemId],
      );
      assert.equal(grantRows.rows[0]?.count, 1);
      assert.equal(grantEvents.rows[0]?.count, 1);

      // Distinct trusted operations may grant multiple owned instances of the same cosmetic.
      // This is intentional: idempotency deduplicates retries, not independent rewards.
      const [independentGrantA, independentGrantB] = await Promise.all([
        store.grant({ ...grantCommand, idempotencyKey: "reward:mission-02:account-a" }),
        store.grant({ ...grantCommand, idempotencyKey: "reward:mission-03:account-a" }),
      ]);
      assert.equal(independentGrantA.status, "granted");
      assert.equal(independentGrantB.status, "granted");
      assert.notEqual(independentGrantA.itemInstanceId, independentGrantB.itemInstanceId);
      const independentGrantCount = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_items " +
        "WHERE account_id = 'account-a' AND cosmetic_id = 'outfit_alpha' AND ownership_authority = 'psz'",
      );
      assert.equal(independentGrantCount.rows[0]?.count, 4);

      // Simulate a lost database response after COMMIT reached PostgreSQL.
      // The caller sees an error, but retrying the same key must discover the committed result.
      let loseCommitAcknowledgement = true;
      const commitLossPool = {
        async connect() {
          const client = await pool.connect();
          return new Proxy(client, {
            get(target, property) {
              if (property === "query") {
                return async (...args: Parameters<typeof target.query>) => {
                  const result = await target.query(...args);
                  const queryArg = (args as unknown[])[0];
                  const sql = typeof queryArg === "string" ? queryArg : (queryArg as { text?: string } | undefined)?.text;
                  if (sql?.trim().toUpperCase() === "COMMIT" && loseCommitAcknowledgement) {
                    loseCommitAcknowledgement = false;
                    throw new Error("Simulated connection loss after PostgreSQL committed.");
                  }
                  return result;
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      } as unknown as Pool;
      const commitLossStore = new PostgresPlayerInventoryStore(commitLossPool);
      const ambiguousCommitCommand = {
        ...grantCommand,
        idempotencyKey: "reward:ambiguous-commit:account-a",
      };
      await assert.rejects(commitLossStore.grant(ambiguousCommitCommand), /Simulated connection loss/);
      const recoveredCommit = await store.grant(ambiguousCommitCommand);
      assert.equal(recoveredCommit.status, "replayed");
      const recoveredCommitRows = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_items WHERE grant_idempotency_key = $1",
        [ambiguousCommitCommand.idempotencyKey],
      );
      assert.equal(recoveredCommitRows.rows[0]?.count, 1);

      // A database failure before COMMIT must roll back the operation, item, and event together.
      let failBeforeCommit = true;
      const preCommitFailurePool = {
        async connect() {
          const client = await pool.connect();
          return new Proxy(client, {
            get(target, property) {
              if (property === "query") {
                return async (...args: Parameters<typeof target.query>) => {
                  const queryArg = (args as unknown[])[0];
                  const sql = typeof queryArg === "string" ? queryArg : (queryArg as { text?: string } | undefined)?.text;
                  if (failBeforeCommit && sql?.includes("INSERT INTO player_inventory_events")) {
                    failBeforeCommit = false;
                    throw new Error("Simulated database failure before COMMIT.");
                  }
                  return target.query(...args);
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      } as unknown as Pool;
      const preCommitFailureStore = new PostgresPlayerInventoryStore(preCommitFailurePool);
      const preCommitCommand = {
        ...grantCommand,
        idempotencyKey: "reward:pre-commit-failure:account-a",
      };
      await assert.rejects(preCommitFailureStore.grant(preCommitCommand), /Simulated database failure/);
      const rolledBackRetry = await store.grant(preCommitCommand);
      assert.equal(rolledBackRetry.status, "granted");
      const preCommitRows = await pool.query(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM player_inventory_operations WHERE idempotency_key = $1) AS operations, " +
        "(SELECT COUNT(*)::int FROM player_inventory_items WHERE grant_idempotency_key = $1) AS items, " +
        "(SELECT COUNT(*)::int FROM player_inventory_events WHERE idempotency_key = $1) AS events",
        [preCommitCommand.idempotencyKey],
      );
      assert.deepEqual(preCommitRows.rows[0], { operations: 1, items: 1, events: 1 });

      // A pre-existing grant operation with a different payload must conflict on replay.
      const collisionItemId = randomUUID();
      const collisionClient = await pool.connect();
      try {
        await collisionClient.query("BEGIN");
        await collisionClient.query(
          "INSERT INTO player_inventory_operations " +
          "(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, actor_id, reason_code) " +
          "VALUES ($1, 'event-key-collision', 'grant', " +
          "jsonb_build_object('operationType', 'grant', 'accountId', 'account-a', 'cosmeticId', 'outfit_alpha', " +
          "'origin', 'reward', 'actorKind', 'system', 'actorId', 'fixture', 'reasonCode', 'fixture_grant'), $2, 'system', 'fixture', 'fixture_grant')",
          [randomUUID(), collisionItemId],
        );
        await collisionClient.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'event-key-collision')",
          [collisionItemId],
        );
        await collisionClient.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-a', 'granted', 'system', 'fixture', 'fixture_grant', 'event-key-collision', 1, 'available')",
          [randomUUID(), collisionItemId],
        );
        await collisionClient.query("COMMIT");
      } catch (error) {
        await collisionClient.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        collisionClient.release();
      }
      assert.deepEqual(await store.grant({ ...grantCommand, idempotencyKey: "event-key-collision" }), {
        status: "conflict",
      });
      const rolledBack = await pool.query(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM player_inventory_operations WHERE idempotency_key = 'event-key-collision') AS operations, " +
        "(SELECT COUNT(*)::int FROM player_inventory_items WHERE grant_idempotency_key = 'event-key-collision') AS items",
      );
      assert.deepEqual(rolledBack.rows[0], { operations: 1, items: 1 });

      const steamItemId = randomUUID();
      const steamFixtureClient = await pool.connect();
      try {
        await steamFixtureClient.query("BEGIN");
        await steamFixtureClient.query(
          "INSERT INTO player_inventory_operations " +
          "(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, actor_id, reason_code) " +
          "VALUES ($1, 'steam:revoke-test', 'grant', " +
          "'{\"operationType\":\"grant\",\"accountId\":\"account-a\",\"cosmeticId\":\"outfit_alpha\",\"origin\":\"steam_import\",\"actorKind\":\"provider\",\"actorId\":\"steam-reconciler\",\"reasonCode\":\"provider_import\"}'::jsonb, " +
          "$2, 'provider', 'steam-reconciler', 'provider_import')",
          [randomUUID(), steamItemId],
        );
        await steamFixtureClient.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'steam', 'steam_import', 'steam-instance-revoke-test', 'steam-def-20', 'steam:revoke-test')",
          [steamItemId],
        );
        await steamFixtureClient.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-a', 'granted', 'provider', 'steam-reconciler', 'provider_import', 'steam:revoke-test', 1, 'available')",
          [randomUUID(), steamItemId],
        );
        await steamFixtureClient.query("COMMIT");
      } catch (error) {
        await steamFixtureClient.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        steamFixtureClient.release();
      }
      await assert.rejects(
        pool.query(
          "UPDATE player_inventory_items SET state = 'locked', version = version + 1, updated_at = clock_timestamp() " +
          "WHERE item_instance_id = $1",
          [steamItemId],
        ),
        { code: "55000" },
      );
      assert.deepEqual(await store.revoke({
        idempotencyKey: "revoke:steam-item",
        itemInstanceId: steamItemId,
        accountId: "account-a",
        actorKind: "provider",
        actorId: "steam-reconciler",
        reasonCode: "provider_reconcile",
      }), { status: "unsupported_authority" });

      // An account must not be able to revoke another account's item or reserve its idempotency key.
      const crossAccountKey = "admin:cross-account-revoke:" + itemId;
      assert.deepEqual(await store.revoke({
        idempotencyKey: crossAccountKey,
        itemInstanceId: itemId,
        accountId: "account-b",
        actorKind: "admin",
        actorId: "admin-cross-account-probe",
        reasonCode: "support_reversal",
      }), { status: "not_found" });
      const crossAccountOperation = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_operations WHERE idempotency_key = $1",
        [crossAccountKey],
      );
      assert.equal(crossAccountOperation.rows[0]?.count, 0);
      const crossAccountItem = await pool.query<{ state: string; version: string }>(
        "SELECT state, version FROM player_inventory_items WHERE item_instance_id = $1 AND account_id = 'account-a'",
        [itemId],
      );
      assert.deepEqual(crossAccountItem.rows[0], { state: "available", version: "1" });

      const revokeCommand = {
        idempotencyKey: crossAccountKey,
        itemInstanceId: itemId,
        accountId: "account-a",
        actorKind: "admin" as const,
        actorId: "admin-principal-01",
        reasonCode: "support_reversal",
      };
      assert.deepEqual(await store.revoke(revokeCommand), { status: "revoked", itemInstanceId: itemId });
      assert.deepEqual(await store.revoke(revokeCommand), { status: "replayed", itemInstanceId: itemId });
      assert.deepEqual(await store.revoke({ ...revokeCommand, reasonCode: "different_reason" }), { status: "conflict" });

      // UUID text is case-insensitive; normalize before persisting the idempotency payload.
      const uppercaseUuidGrant = await store.grant({
        ...grantCommand,
        idempotencyKey: "reward:uppercase-uuid-revoke:account-a",
      });
      assert.equal(uppercaseUuidGrant.status, "granted");
      if (uppercaseUuidGrant.status !== "granted") throw new Error("Expected uppercase UUID fixture grant.");
      const uppercaseUuid = uppercaseUuidGrant.itemInstanceId.toUpperCase();
      const uppercaseUuidRevoke = await store.revoke({
        idempotencyKey: "admin:uppercase-uuid-revoke:" + uppercaseUuid,
        itemInstanceId: uppercaseUuid,
        accountId: "account-a",
        actorKind: "admin",
        actorId: "uppercase-uuid-test",
        reasonCode: "uuid_case_test",
      });
      assert.deepEqual(uppercaseUuidRevoke, {
        status: "revoked",
        itemInstanceId: uppercaseUuidGrant.itemInstanceId,
      });
      assert.deepEqual(await store.revoke({
        idempotencyKey: "admin:uppercase-uuid-revoke:" + uppercaseUuid,
        itemInstanceId: uppercaseUuid,
        accountId: "account-a",
        actorKind: "admin",
        actorId: "uppercase-uuid-test",
        reasonCode: "uuid_case_test",
      }), {
        status: "replayed",
        itemInstanceId: uppercaseUuidGrant.itemInstanceId,
      });

      // Revoke must recover when PostgreSQL commits but the client loses the acknowledgement.
      const ambiguousRevokeGrant = await store.grant({
        ...grantCommand,
        idempotencyKey: "reward:ambiguous-revoke:account-a",
      });
      assert.equal(ambiguousRevokeGrant.status, "granted");
      let loseRevokeCommitAcknowledgement = true;
      const revokeCommitLossPool = {
        async connect() {
          const client = await pool.connect();
          return new Proxy(client, {
            get(target, property) {
              if (property === "query") {
                return async (...args: Parameters<typeof target.query>) => {
                  const result = await target.query(...args);
                  const queryArg = (args as unknown[])[0];
                  const sql = typeof queryArg === "string" ? queryArg : (queryArg as { text?: string } | undefined)?.text;
                  if (sql?.trim().toUpperCase() === "COMMIT" && loseRevokeCommitAcknowledgement) {
                    loseRevokeCommitAcknowledgement = false;
                    throw new Error("Simulated connection loss after revoke COMMIT.");
                  }
                  return result;
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      } as unknown as Pool;
      const revokeCommitLossStore = new PostgresPlayerInventoryStore(revokeCommitLossPool);
      const ambiguousRevokeCommand = {
        idempotencyKey: "admin:ambiguous-revoke:" + ambiguousRevokeGrant.itemInstanceId,
        itemInstanceId: ambiguousRevokeGrant.itemInstanceId,
        accountId: "account-a",
        actorKind: "admin" as const,
        actorId: "admin-ambiguous-revoke",
        reasonCode: "support_reversal",
      };
      await assert.rejects(
        revokeCommitLossStore.revoke(ambiguousRevokeCommand),
        /Simulated connection loss after revoke COMMIT/,
      );
      assert.deepEqual(await store.revoke(ambiguousRevokeCommand), {
        status: "replayed",
        itemInstanceId: ambiguousRevokeGrant.itemInstanceId,
      });
      const ambiguousRevokeCounts = await pool.query(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM player_inventory_operations WHERE idempotency_key = $1) AS operations, " +
        "(SELECT COUNT(*)::int FROM player_inventory_events WHERE item_instance_id = $2 AND event_type = 'revoked') AS events",
        [ambiguousRevokeCommand.idempotencyKey, ambiguousRevokeGrant.itemInstanceId],
      );
      assert.deepEqual(ambiguousRevokeCounts.rows[0], { operations: 1, events: 1 });

      const finalState = await pool.query<{ state: string; version: string }>(
        "SELECT state, version FROM player_inventory_items WHERE item_instance_id = $1",
        [itemId],
      );
      assert.deepEqual(finalState.rows[0], { state: "revoked", version: "2" });
      const eventCount = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_events WHERE item_instance_id = $1",
        [itemId],
      );
      assert.equal(eventCount.rows[0]?.count, 2);

      const missing = await store.revoke({
        ...revokeCommand,
        idempotencyKey: "admin:missing-item",
        itemInstanceId: randomUUID(),
      });
      assert.deepEqual(missing, { status: "not_found" });
      const noPartialOperation = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_operations WHERE idempotency_key = 'admin:missing-item'",
      );
      assert.equal(noPartialOperation.rows[0]?.count, 0);

      // A direct item insert cannot commit without its grant operation and granted event.
      const incompleteGrantClient = await pool.connect();
      const incompleteGrantId = randomUUID();
      try {
        await incompleteGrantClient.query("BEGIN");
        await incompleteGrantClient.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'fixture:incomplete-grant')",
          [incompleteGrantId],
        );
        await assert.rejects(incompleteGrantClient.query("COMMIT"), { code: "23514" });
      } finally {
        await incompleteGrantClient.query("ROLLBACK").catch(() => undefined);
        incompleteGrantClient.release();
      }
      const incompleteGrantCount = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_items WHERE item_instance_id = $1",
        [incompleteGrantId],
      );
      assert.equal(incompleteGrantCount.rows[0]?.count, 0);

      // A complete-looking grant tuple with a mismatched immutable JSON payload must fail.
      const malformedPayloadClient = await pool.connect();
      const malformedPayloadItemId = randomUUID();
      try {
        await malformedPayloadClient.query("BEGIN");
        await malformedPayloadClient.query(
          "INSERT INTO player_inventory_operations " +
          "(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, actor_id, reason_code) " +
          "VALUES ($1, 'fixture:malformed-payload', 'grant', " +
          "jsonb_build_object('operationType', 'grant', 'accountId', 'account-a', 'cosmeticId', 'wrong_cosmetic', " +
          "'origin', 'reward', 'actorKind', 'system', 'actorId', 'payload-test', 'reasonCode', 'payload_test'), " +
          "$2, 'system', 'payload-test', 'payload_test')",
          [randomUUID(), malformedPayloadItemId],
        );
        await malformedPayloadClient.query(
          "INSERT INTO player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
          "VALUES ($1, 'account-a', 'outfit_alpha', 'psz', 'reward', 'fixture:malformed-payload')",
          [malformedPayloadItemId],
        );
        await malformedPayloadClient.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-a', 'granted', 'system', 'payload-test', 'payload_test', 'fixture:malformed-payload', 1, 'available')",
          [randomUUID(), malformedPayloadItemId],
        );
        await assert.rejects(malformedPayloadClient.query("COMMIT"), { code: "23514" });
      } finally {
        await malformedPayloadClient.query("ROLLBACK").catch(() => undefined);
        malformedPayloadClient.release();
      }
      const malformedPayloadCount = await pool.query(
        "SELECT COUNT(*)::int AS count FROM player_inventory_items WHERE item_instance_id = $1",
        [malformedPayloadItemId],
      );
      assert.equal(malformedPayloadCount.rows[0]?.count, 0);

      // A projection state change cannot commit without its matching append-only event.
      const stateGuardClient = await pool.connect();
      try {
        await stateGuardClient.query("BEGIN");
        await stateGuardClient.query(
          "UPDATE player_inventory_items SET state = 'revoked', version = version + 1 " +
          "WHERE item_instance_id = $1",
          [independentGrantA.itemInstanceId],
        );
        await assert.rejects(stateGuardClient.query("COMMIT"), { code: "23514" });
      } finally {
        await stateGuardClient.query("ROLLBACK").catch(() => undefined);
        stateGuardClient.release();
      }
      const stateAfterRejectedCommit = await pool.query<{ state: string; version: string }>(
        "SELECT state, version FROM player_inventory_items WHERE item_instance_id = $1",
        [independentGrantA.itemInstanceId],
      );
      assert.deepEqual(stateAfterRejectedCommit.rows[0], { state: "available", version: "1" });

      // State changes must increment the optimistic version exactly once.
      const versionGuardClient = await pool.connect();
      try {
        await versionGuardClient.query("BEGIN");
        await assert.rejects(
          versionGuardClient.query(
            "UPDATE player_inventory_items SET state = 'locked' WHERE item_instance_id = $1",
            [independentGrantB.itemInstanceId],
          ),
          { code: "55000" },
        );
      } finally {
        await versionGuardClient.query("ROLLBACK").catch(() => undefined);
        versionGuardClient.release();
      }

      // More than one event cannot claim the same persisted state transition.
      const duplicateTransitionClient = await pool.connect();
      try {
        await duplicateTransitionClient.query("BEGIN");
        await duplicateTransitionClient.query(
          "UPDATE player_inventory_items SET state = 'locked', version = version + 1 WHERE item_instance_id = $1",
          [independentGrantB.itemInstanceId],
        );
        await duplicateTransitionClient.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, from_state, to_state) " +
          "VALUES ($1, $2, 'account-a', 'locked', 'system', 'duplicate-transition', 'duplicate_transition', $3, 2, 'available', 'locked')",
          [randomUUID(), independentGrantB.itemInstanceId, "fixture:duplicate-transition-a"],
        );
        await assert.rejects(
          duplicateTransitionClient.query(
            "INSERT INTO player_inventory_events " +
            "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, from_state, to_state) " +
            "VALUES ($1, $2, 'account-a', 'locked', 'system', 'duplicate-transition', 'duplicate_transition', $3, 2, 'available', 'locked')",
            [randomUUID(), independentGrantB.itemInstanceId, "fixture:duplicate-transition-b"],
          ),
          { code: "23505" },
        );
      } finally {
        await duplicateTransitionClient.query("ROLLBACK").catch(() => undefined);
        duplicateTransitionClient.release();
      }
      const duplicateTransitionState = await pool.query<{ state: string; version: string }>(
        "SELECT state, version FROM player_inventory_items WHERE item_instance_id = $1",
        [independentGrantB.itemInstanceId],
      );
      assert.deepEqual(duplicateTransitionState.rows[0], { state: "available", version: "1" });

      // A future-dated orphan event cannot poison a later legitimate transition.
      const orphanEventClient = await pool.connect();
      try {
        await orphanEventClient.query("BEGIN");
        await orphanEventClient.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, from_state, to_state, occurred_at) " +
          "VALUES ($1, $2, 'account-a', 'locked', 'system', 'orphan-event-test', 'orphan_event', 'fixture:orphan-future-event', 2, 'available', 'locked', '2099-01-01T00:00:00Z')",
          [randomUUID(), independentGrantB.itemInstanceId],
        );
        await assert.rejects(orphanEventClient.query("COMMIT"), { code: "23514" });
      } finally {
        await orphanEventClient.query("ROLLBACK").catch(() => undefined);
        orphanEventClient.release();
      }

      // Repeated lock/unlock cycles use a monotonically increasing event version.
      let transitionVersion = 1;
      for (const transition of [
        { from: "available", to: "locked", event: "locked" },
        { from: "locked", to: "available", event: "unlocked" },
        { from: "available", to: "locked", event: "locked" },
      ]) {
        const transitionClient = await pool.connect();
        try {
          await transitionClient.query("BEGIN");
          await transitionClient.query(
            "UPDATE player_inventory_items SET state = $2, version = version + 1, updated_at = clock_timestamp() " +
            "WHERE item_instance_id = $1 AND state = $3",
            [independentGrantB.itemInstanceId, transition.to, transition.from],
          );
          await transitionClient.query(
            "INSERT INTO player_inventory_events " +
            "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, from_state, to_state) " +
            "VALUES ($1, $2, 'account-a', $3, 'system', 'cycle-test', 'cycle_test', $4, $7, $5, $6)",
            [randomUUID(), independentGrantB.itemInstanceId, transition.event,
              "fixture:transition-cycle:" + transition.event + ":" + transition.to + ":" + randomUUID(),
              transition.from, transition.to, transitionVersion + 1],
          );
          await transitionClient.query("COMMIT");
          transitionVersion += 1;
        } catch (error) {
          await transitionClient.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          transitionClient.release();
        }
      }
      const repeatedTransitionState = await pool.query<{ state: string; version: string }>(
        "SELECT state, version FROM player_inventory_items WHERE item_instance_id = $1",
        [independentGrantB.itemInstanceId],
      );
      assert.deepEqual(repeatedTransitionState.rows[0], { state: "locked", version: "4" });

      assert.deepEqual(await store.revoke({
        idempotencyKey: "admin:state-guard-valid-revoke",
        itemInstanceId: independentGrantA.itemInstanceId,
        accountId: "account-a",
        actorKind: "admin",
        actorId: "state-guard-test",
        reasonCode: "state_guard_test",
      }), { status: "revoked", itemInstanceId: independentGrantA.itemInstanceId });

      // Database constraints reject invalid states, malformed transitions, duplicate grants and owner mismatches.
      await assert.rejects(
        pool.query(
          "UPDATE player_inventory_items SET state = 'equipped', version = version + 1, updated_at = clock_timestamp() WHERE item_instance_id = $1",
          [itemId],
        ),
        { code: "23514" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, from_state, to_state) " +
          "VALUES ($1, $2, 'account-a', 'locked', 'admin', 'invalid_transition', 'fixture:invalid-transition', 2, 'available', 'revoked')",
          [randomUUID(), itemId],
        ),
        { code: "23514" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-a', 'granted', 'system', 'duplicate_grant', 'fixture:duplicate-grant', 1, 'available')",
          [randomUUID(), itemId],
        ),
        { code: "23505" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO player_inventory_events " +
          "(event_id, item_instance_id, account_id, event_type, from_state, actor_kind, reason_code, idempotency_key, item_version, to_state) " +
          "VALUES ($1, $2, 'account-b', 'locked', 'available', 'system', 'wrong_owner', 'fixture:wrong-owner', 99, 'locked')",
          [randomUUID(), itemId],
        ),
        { code: "23503" },
      );

      // Both ledgers are immutable even when a privileged SQL session bypasses runtime grants.
      await assert.rejects(
        pool.query("UPDATE player_inventory_events SET reason_code = 'tampered' WHERE item_instance_id = $1", [itemId]),
        { code: "55000" },
      );
      await assert.rejects(
        pool.query("DELETE FROM player_inventory_events WHERE item_instance_id = $1", [itemId]),
        { code: "55000" },
      );
      await assert.rejects(
        pool.query("TRUNCATE player_inventory_events"),
        { code: "55000" },
      );
      await assert.rejects(
        pool.query("UPDATE player_inventory_operations SET reason_code = 'tampered' WHERE idempotency_key = $1", [grantKey]),
        { code: "55000" },
      );
      await assert.rejects(
        pool.query("DELETE FROM player_inventory_operations WHERE idempotency_key = $1", [grantKey]),
        { code: "55000" },
      );
      await assert.rejects(
        pool.query("TRUNCATE player_inventory_operations"),
        { code: "55000" },
      );
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
