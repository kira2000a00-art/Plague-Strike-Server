import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { assertExpiredMatchRecoverySchema } from "./expired-match-recovery-worker-main.js";
import { runExpiredMatchLeaseShardRecovery } from "./postgres-maintenance.js";

const databaseUrl = process.env.DATABASE_URL;

test("migration runner applies ordered migrations once and rejects checksum drift", { skip: !databaseUrl }, async () => {
  const databaseName = "psz_migration_runner_" + randomUUID().replaceAll("-", "");
  const adminUrl = new URL(databaseUrl!);
  adminUrl.pathname = "/postgres";
  const adminPool = new Pool({ connectionString: adminUrl.toString(), max: 2 });
  let databaseCreated = false;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const isolatedUrl = new URL(databaseUrl!);
    isolatedUrl.pathname = "/" + databaseName;
    pool = new Pool({ connectionString: isolatedUrl.toString(), max: 20 });
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));

    const first = await runMigrations(pool!, migrations, "up");
    assert.equal(first.length, migrations.length);
    assert.ok(first.every(item => item.state === "applied"));

    // Exercise the worker startup preflight against the real disposable PostgreSQL schema,
    // including the migration ledger, generated match columns and all 16 seeded shards.
    const recoveryLedger = await pool!.query<{ version: string; name: string }>(
      "SELECT version, name FROM public.schema_migrations WHERE version IN ('032', '033') ORDER BY version",
    );
    assert.deepEqual(recoveryLedger.rows, [
      { version: "032", name: "032_expired_match_recovery_scan_cursor.sql" },
      { version: "033", name: "033_expired_match_recovery_shards.sql" },
    ]);
    // The migration-owner connection is intentionally rejected as a worker identity.
    await assert.rejects(
      () => assertExpiredMatchRecoverySchema(pool!),
      /dedicated non-privileged LOGIN role/,
    );

    // Verify the documented grants with a real non-owner PostgreSQL login.
    const roleName = "psz_recovery_test_" + randomUUID().replaceAll("-", "");
    const password = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    let roleCreated = false;
    let runtimePool: Pool | undefined;
    try {
      await pool!.query(
        `CREATE ROLE "${roleName}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
      roleCreated = true;

      const grantClient = await pool!.connect();
      const grantSql = await readFile(
        new URL("../ops/postgres/grant-expired-match-recovery-worker.sql", import.meta.url),
        "utf8",
      );
      const inheritedRoleName = "psz_recovery_inherited_" + randomUUID().replaceAll("-", "");
      let inheritedRoleCreated = false;
      try {
        await grantClient.query("SELECT set_config($1, $2, false)", [
          "psz.expired_match_recovery_role",
          roleName,
        ]);

        await pool!.query(`CREATE ROLE "${inheritedRoleName}" NOLOGIN`);
        inheritedRoleCreated = true;
        await pool!.query(`GRANT "${inheritedRoleName}" TO "${roleName}"`);
        await assert.rejects(
          () => grantClient.query(grantSql),
          /must not be a member of any other role/,
        );
        await pool!.query(`REVOKE "${inheritedRoleName}" FROM "${roleName}"`);

        await grantClient.query(grantSql);
      } finally {
        grantClient.release();
        if (inheritedRoleCreated) {
          await pool!.query(`DROP ROLE "${inheritedRoleName}"`);
        }
      }

      const runtimeUrl = new URL(isolatedUrl.toString());
      runtimeUrl.username = roleName;
      runtimeUrl.password = password;
      runtimePool = new Pool({ connectionString: runtimeUrl.toString(), max: 20 });

      await assertExpiredMatchRecoverySchema(runtimePool);
      assert.deepEqual(await runExpiredMatchLeaseShardRecovery(runtimePool, {
        limit: 1,
        leaseSeconds: 60,
        maxShards: 16,
      }), {
        examined: 0,
        recovered: 0,
        skipped: 0,
        inconsistent: 0,
        shardsClaimed: 16,
      });

      // Exercise the complete reconciliation transaction as the restricted runtime role.
      const matchId = randomUUID();
      const serverId = randomUUID();
      await pool!.query(
        "INSERT INTO public.server_instances (" +
        "server_instance_id, provider_server_id, region, build_id, game_port, max_players, " +
        "current_players, status, heartbeat_token_hash, process_generation" +
        ") VALUES ($1::uuid, $2, 'europe', 'recovery-test-build', 27015, 10, 10, 'in_match', $3, 1)",
        [serverId, "psz-recovery-test-" + serverId, "a".repeat(64)],
      );
      await pool!.query(
        "INSERT INTO public.matchmaking_matches (" +
        "match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, " +
        "allocated_at, started_at, lease_expires_at, last_lifecycle_event" +
        ") VALUES ($1::uuid, 'containment', 'europe', 'recovery-test-build', 'in_progress', " +
        "clock_timestamp() + INTERVAL '1 hour', $2::uuid, clock_timestamp() - INTERVAL '1 hour', " +
        "clock_timestamp() - INTERVAL '30 minutes', clock_timestamp() - INTERVAL '1 second', 'started')",
        [matchId, serverId],
      );

      for (let index = 0; index < 10; index += 1) {
        const ticketId = randomUUID();
        const accountId = "psz-recovery-runtime-account-" + matchId + "-" + index;
        const requestId = "psz-recovery-runtime-request-" + matchId + "-" + index;
        await pool!.query(
          "INSERT INTO public.matchmaking_tickets (" +
          "ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at" +
          ") VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'recovery-test-build', 'matched', $4, " +
          "clock_timestamp() + INTERVAL '1 hour')",
          [ticketId, accountId, requestId, matchId],
        );
        await pool!.query(
          "INSERT INTO public.match_allocations (" +
          "allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at" +
          ") VALUES ($1, $2, $3, $4, 1, 'allocated', clock_timestamp() - INTERVAL '1 second')",
          [requestId, accountId, matchId, serverId],
        );
        await pool!.query(
          "INSERT INTO public.matchmaking_match_players (" +
          "match_id, ticket_id, account_id, allocation_request_id, team, team_slot" +
          ") VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
          [matchId, ticketId, accountId, requestId, index < 5 ? 0 : 1, index % 5],
        );
      }

      await pool!.query(
        "INSERT INTO public.admission_reservations (" +
        "reservation_id, account_id, match_id, server_instance_id, status, expires_at, protected_grant_token" +
        ") VALUES ($1, $2, $3, $4, 'reserved', clock_timestamp() - INTERVAL '1 second', 'test-only-protected-grant')",
        ["psz-recovery-reservation-" + matchId, "psz-recovery-runtime-account-" + matchId + "-0", matchId, serverId],
      );

      // Simulate a process dying after PostgreSQL commits reconciliation but
      // before the worker receives the COMMIT response. The next attempt must
      // not apply terminal transitions a second time.
      const originalRuntimeConnect = runtimePool.connect.bind(runtimePool);
      let reconciliationWriteSeen = false;
      const crashAfterCommitPool = {
        query: runtimePool.query.bind(runtimePool),
        connect: async () => {
          const client = await originalRuntimeConnect();
          return new Proxy(client, {
            get(target, property) {
              if (property === "query") {
                return async (...args: any[]) => {
                  const result = await Reflect.apply(target.query, target, args);
                  const sql = args[0];
                  if (typeof sql === "string" &&
                      sql.startsWith("UPDATE matchmaking_matches SET status = 'failed'")) {
                    reconciliationWriteSeen = true;
                  }
                  if (sql === "COMMIT" && reconciliationWriteSeen) {
                    throw new Error("simulated worker crash after reconciliation commit");
                  }
                  return result;
                };
              }
              if (property === "release") return target.release.bind(target);
              return Reflect.get(target, property, target);
            },
          });
        },
      } as unknown as Pool;

      await assert.rejects(
        runExpiredMatchLeaseShardRecovery(crashAfterCommitPool, {
          limit: 1,
          leaseSeconds: 60,
          maxShards: 16,
        }),
        /simulated worker crash after reconciliation commit/,
      );
      assert.equal(reconciliationWriteSeen, true,
        "the simulated failure must happen only after the match reconciliation write");

      const reconciledMatch = await pool!.query<{
        status: string;
        server_instance_id: string | null;
        started_at: Date | null;
        lease_expires_at: Date | null;
        last_error_code: string | null;
      }>(
        "SELECT status, server_instance_id, started_at, lease_expires_at, last_error_code " +
        "FROM public.matchmaking_matches WHERE match_id = $1::uuid",
        [matchId],
      );
      assert.deepEqual(reconciledMatch.rows[0], {
        status: "failed",
        server_instance_id: null,
        started_at: null,
        lease_expires_at: null,
        last_error_code: "match_lease_expired",
      });

      const reconciled = await pool!.query<{
        server_status: string;
        expired_allocations: number;
        expired_tickets: number;
        detached_tickets: number;
        reservation_status: string;
        protected_grant_token: string | null;
      }>(`
        SELECT
          (SELECT status FROM public.server_instances WHERE server_instance_id = $1::uuid) AS server_status,
          (SELECT count(*)::int FROM public.match_allocations WHERE match_id = $2 AND status = 'expired') AS expired_allocations,
          (SELECT count(*)::int FROM public.matchmaking_tickets WHERE account_id LIKE $3 AND status = 'expired') AS expired_tickets,
          (SELECT count(*)::int FROM public.matchmaking_tickets WHERE match_id IS NULL AND account_id LIKE $3) AS detached_tickets,
          (SELECT status FROM public.admission_reservations WHERE match_id = $2) AS reservation_status,
          (SELECT protected_grant_token FROM public.admission_reservations WHERE match_id = $2) AS protected_grant_token
      `, [serverId, matchId, "psz-recovery-runtime-account-" + matchId + "-%"]);
      assert.deepEqual(reconciled.rows[0], {
        server_status: "offline",
        expired_allocations: 10,
        expired_tickets: 10,
        detached_tickets: 10,
        reservation_status: "expired",
        protected_grant_token: null,
      });

      // Simulate a retry after the database commit succeeded but the worker
      // did not receive/record the successful response. A completed match
      // must no longer be selected or have its terminal state applied twice.
      assert.deepEqual(await runExpiredMatchLeaseShardRecovery(runtimePool, {
        limit: 1,
        leaseSeconds: 60,
        maxShards: 16,
      }), {
        examined: 0,
        recovered: 0,
        skipped: 0,
        inconsistent: 0,
        shardsClaimed: 16,
      });

      // Check read access to every relation/column used by recovery reconciliation.
      await runtimePool.query(
        "SELECT server_instance_id, process_generation, status FROM public.server_instances LIMIT 0",
      );
      await runtimePool.query(
        "SELECT match_id, account_id, allocation_request_id, server_instance_id, server_process_generation, status, expires_at FROM public.match_allocations LIMIT 0",
      );
      await runtimePool.query(
        "SELECT match_id, server_instance_id, status, expires_at FROM public.admission_reservations LIMIT 0",
      );
      await runtimePool.query(
        "SELECT ticket_id, account_id, match_id, status FROM public.matchmaking_tickets LIMIT 0",
      );
      await runtimePool.query(
        "SELECT match_id, ticket_id, account_id, allocation_request_id FROM public.matchmaking_match_players LIMIT 0",
      );

      // WHERE FALSE still performs PostgreSQL privilege checks without mutating rows.
      for (const statement of [
        "UPDATE public.expired_match_recovery_shard_ownership SET owner_id = NULL, ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp(), updated_at = clock_timestamp() WHERE FALSE",
        "UPDATE public.expired_match_recovery_shard_cursor SET last_scan_id = 0, scan_ceiling_id = 0, updated_at = clock_timestamp() WHERE FALSE",
        "UPDATE public.matchmaking_matches SET status = 'failed', server_instance_id = NULL, allocated_at = NULL, started_at = NULL, lease_expires_at = NULL, last_error_code = 'match_lease_expired', updated_at = clock_timestamp() WHERE FALSE",
        "UPDATE public.server_instances SET status = 'offline', updated_at = clock_timestamp() WHERE FALSE",
        "UPDATE public.match_allocations SET status = 'expired' WHERE FALSE",
        "UPDATE public.admission_reservations SET status = CASE WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'cancelled' END, protected_grant_token = NULL WHERE FALSE",
        "UPDATE public.matchmaking_tickets SET status = 'expired', match_id = NULL, updated_at = clock_timestamp() WHERE FALSE",
      ]) {
        await runtimePool.query(statement);
      }

      await runtimePool.query("BEGIN");
      try {
        await runtimePool.query(
          "SELECT shard_id FROM public.expired_match_recovery_shard_ownership LIMIT 1 FOR SHARE",
        );
        await runtimePool.query(
          "SELECT server_instance_id FROM public.server_instances LIMIT 1 FOR UPDATE",
        );
        await runtimePool.query(
          "SELECT match_id FROM public.matchmaking_matches LIMIT 1 FOR UPDATE",
        );
        await runtimePool.query("ROLLBACK");
      } catch (error) {
        await runtimePool.query("ROLLBACK").catch(() => undefined);
        throw error;
      }

      const privilegeCheck = await runtimePool.query<{
        can_insert: boolean;
        can_delete: boolean;
        can_read_grant_token: boolean;
        can_update_match_identity: boolean;
      }>(`
        SELECT
          has_table_privilege(current_user, 'public.matchmaking_matches', 'INSERT') AS can_insert,
          has_table_privilege(current_user, 'public.matchmaking_matches', 'DELETE') AS can_delete,
          has_column_privilege(current_user, 'public.admission_reservations', 'protected_grant_token', 'SELECT') AS can_read_grant_token,
          has_column_privilege(current_user, 'public.matchmaking_matches', 'match_id', 'UPDATE') AS can_update_match_identity
      `);
      assert.deepEqual(privilegeCheck.rows[0], {
        can_insert: false,
        can_delete: false,
        can_read_grant_token: false,
        can_update_match_identity: false,
      });
    } finally {
      await runtimePool?.end();
      if (roleCreated) {
        await pool!.query(`DROP OWNED BY "${roleName}"`);
        await pool!.query(`DROP ROLE "${roleName}"`);
      }
    }

    const second = await runMigrations(pool!, migrations, "up");
    assert.ok(second.every(item => item.state === "applied"));

    const changed = [
      ...migrations.map((migration, index) => index === 0
        ? { ...migration, sql: migration.sql + "\n-- intentional checksum test\n" }
        : migration),
      { version: "999", name: "999_pending_probe.sql", sql: "CREATE TABLE migration_pending_probe (id INTEGER);" },
    ];
    await assert.rejects(
      runMigrations(pool!, changed, "up"),
      /has changed; refusing to modify database history/,
    );
    const pending = await pool!.query("SELECT 1 FROM public.schema_migrations WHERE version = '999'");
    assert.equal(pending.rowCount, 0);
  } finally {
    await pool?.end();
    if (databaseCreated) await adminPool.query(`DROP DATABASE "${databaseName}"`);
    await adminPool.end();
  }
});
