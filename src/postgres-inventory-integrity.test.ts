import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

test(
  "inventory integrity triggers enforce canonical grants, restricted worker privileges and category locking",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_inventory_integrity_test_" + randomUUID().replaceAll("-", "");
    const role = "psz_inventory_worker_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 5 });
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });
    let roleCreated = false;

    const migration = async (name: string, rewritePublic = false) => {
      const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
      const quotedSchema = '"' + schema.replaceAll('"', '""') + '"';
      return rewritePublic
        ? sql.replaceAll("public.", quotedSchema + ".")
          .replaceAll("pg_catalog, public", "pg_catalog, " + quotedSchema)
        : sql;
    };

    const insertGrant = async (
      client: import("pg").PoolClient,
      accountId: string,
      itemId: string,
      key: string,
      payloadCosmeticId: string,
    ) => {
      await client.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, grant_idempotency_key) " +
        "VALUES ($1, $2, 'outfit_alpha', 'psz', 'reward', $3)",
        [itemId, accountId, key],
      );
      await client.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, reason_code, idempotency_key, item_version, to_state) " +
        "VALUES ($1, $2, $3, 'granted', 'system', 'mission_reward', $4, 1, 'available')",
        [randomUUID(), itemId, accountId, key],
      );
      await client.query(
        "INSERT INTO player_inventory_operations " +
        "(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, reason_code) " +
        "VALUES ($1, $2, 'grant', $3::jsonb, $4, 'system', 'mission_reward')",
        [
          randomUUID(),
          key,
          JSON.stringify({
            operationType: "grant",
            accountId,
            cosmeticId: payloadCosmeticId,
            origin: "reward",
            actorKind: "system",
            actorId: null,
            reasonCode: "mission_reward",
          }),
          itemId,
        ],
      );
    };

    try {
      await admin.query('CREATE SCHEMA "' + schema + '"');
      await admin.query('CREATE ROLE "' + role + '" NOLOGIN');
      roleCreated = true;
      await pool.query(
        "CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
      );
      await pool.query(await migration("075_cosmetic_definitions.sql"));
      await pool.query(await migration("076_player_inventory_ownership.sql"));
      await pool.query(await migration("077_player_inventory_operations.sql"));
      await pool.query(await migration("078_player_inventory_append_only_ledgers.sql"));
      await pool.query(await migration("081_player_inventory_grant_consistency.sql", true));
      await pool.query(await migration("082_player_inventory_payload_consistency.sql", true));
      await pool.query(await migration("087_inventory_event_versioning.sql", true));
      await pool.query(await migration("089_lock_active_cosmetic_category.sql", true));
      await pool.query(await migration("093_secure_inventory_integrity_trigger_functions.sql", true));
      await pool.query(
        "INSERT INTO accounts (account_id) VALUES ('integrity-account'), ('category-account')",
      );
      await pool.query(
        "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
        "VALUES ('outfit_alpha', 'character_outfit', 'Alpha Outfit', 'outfits/alpha')",
      );

      const quotedRole = '"' + role.replaceAll('"', '""') + '"';
      await admin.query('GRANT USAGE ON SCHEMA "' + schema + '" TO ' + quotedRole);
      await admin.query(
        "GRANT INSERT ON " +
        '"' + schema + '".player_inventory_items, ' +
        '"' + schema + '".player_inventory_events, ' +
        '"' + schema + '".player_inventory_operations TO ' + quotedRole,
      );

      const functionPrivileges = await admin.query(
        "SELECT p.proname, p.prosecdef, p.proconfig, " +
        "has_function_privilege($1, p.oid, 'EXECUTE') AS worker_can_execute " +
        "FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace " +
        "WHERE n.nspname = $2 AND p.proname IN (" +
        "'require_player_inventory_state_event', " +
        "'require_player_inventory_operation_consistency', " +
        "'require_player_inventory_event_version') ORDER BY p.proname",
        [role, schema],
      );
      assert.equal(functionPrivileges.rowCount, 3);
      for (const fn of functionPrivileges.rows) {
        assert.equal(fn.prosecdef, true, fn.proname + " must be SECURITY DEFINER");
        assert.equal(fn.worker_can_execute, false, fn.proname + " must not be directly executable by worker");
        assert.ok(
          (fn.proconfig as string[] | null)?.some(value => value.includes("search_path=pg_catalog")),
          fn.proname + " must pin its search_path",
        );
      }
      const selectPrivilege = await admin.query(
        "SELECT has_table_privilege($1, $2 || '.player_inventory_items', 'SELECT') AS can_read_items, " +
        "has_table_privilege($1, $2 || '.player_inventory_events', 'SELECT') AS can_read_events, " +
        "has_table_privilege($1, $2 || '.player_inventory_operations', 'SELECT') AS can_read_operations",
        [role, schema],
      );
      assert.deepEqual(selectPrivilege.rows[0], {
        can_read_items: false,
        can_read_events: false,
        can_read_operations: false,
      });

      const workerPool = new Pool({
        connectionString: databaseUrl,
        max: 1,
        options: "-c search_path=" + schema,
        application_name: "psz-inventory-integrity-worker-test",
      });
      const worker = await workerPool.connect();
      try {
        await worker.query("SET ROLE " + quotedRole);
        await assert.rejects(
          worker.query("SELECT * FROM player_inventory_items"),
          { code: "42501" },
        );
        await assert.rejects(
          worker.query("SELECT " + '"' + schema + '".require_player_inventory_operation_consistency()'),
          { code: "42501" },
        );

        await worker.query("BEGIN");
        await insertGrant(worker, "integrity-account", randomUUID(), "integrity:valid-grant", "outfit_alpha");
        await worker.query("COMMIT");

        await worker.query("BEGIN");
        await insertGrant(worker, "integrity-account", randomUUID(), "integrity:invalid-payload", "different_cosmetic");
        await assert.rejects(worker.query("COMMIT"), { code: "23514" });
        await worker.query("ROLLBACK").catch(() => undefined);
      } finally {
        worker.release();
        await workerPool.end();
      }

      const first = await pool.connect();
      const second = await pool.connect();
      try {
        await first.query("BEGIN");
        const locked = await first.query(
          "SELECT " + '"' + schema + '".psz_inventory_lock_active_cosmetic_definition($1) AS active',
          ["outfit_alpha"],
        );
        assert.equal(locked.rows[0]?.active, true);
        const secondPid = await second.query("SELECT pg_backend_pid() AS pid");
        await second.query("BEGIN");
        const deactivate = second.query(
          "UPDATE cosmetic_categories SET is_active = FALSE WHERE category_key = 'character_outfit'",
        );

        let waitingForLock = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const state = await admin.query(
            "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1",
            [secondPid.rows[0]?.pid],
          );
          if (state.rows[0]?.wait_event_type === "Lock") {
            waitingForLock = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(waitingForLock, true, "category deactivation must wait for the grant's shared row lock");
        await first.query("COMMIT");
        await deactivate;
        await second.query("COMMIT");

        const inactive = await pool.query(
          "SELECT " + '"' + schema + '".psz_inventory_lock_active_cosmetic_definition($1) AS active',
          ["outfit_alpha"],
        );
        assert.equal(inactive.rows[0]?.active, false);
      } finally {
        await first.query("ROLLBACK").catch(() => undefined);
        await second.query("ROLLBACK").catch(() => undefined);
        first.release();
        second.release();
      }
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA IF EXISTS "' + schema.replaceAll('"', '""') + '" CASCADE');
      if (roleCreated) await admin.query('DROP ROLE IF EXISTS "' + role.replaceAll('"', '""') + '"');
      await admin.end();
    }
  },
);
