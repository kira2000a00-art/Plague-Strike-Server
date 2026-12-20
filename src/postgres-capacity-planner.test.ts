import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresCapacityPlanner } from "./postgres-capacity-planner.js";

const databaseUrl = process.env.DATABASE_URL;

async function migrate(pool: Pool): Promise<void> {
  const names = (await readdir(new URL("../migrations/", import.meta.url)))
    .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const migrations = await Promise.all(names.map(async name => ({
    version: name.slice(0, name.indexOf("_")),
    name,
    sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
  })));
  await runMigrations(pool, migrations, "up");
}

test("capacity planner serializes concurrent decisions and enforces regional fleet caps", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const buildId = "psz-capacity-" + suffix;
  const region = "oceania" as const;
  const ticketIds: string[] = [];
  try {
    await migrate(pool);
    for (let index = 0; index < 20; index += 1) {
      const ticketId = randomUUID();
      ticketIds.push(ticketId);
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, $4, 'mutation-wars', $5, clock_timestamp() + INTERVAL '1 hour')",
        [ticketId, "capacity-" + suffix + "-" + index, randomUUID(), region, buildId],
      );
    }

    const config = {
      region,
      buildId,
      spec: {
        region,
        buildId,
        gamePort: 27015,
        maxPlayers: 10,
        machineType: "trusted-small",
        imageId: "trusted-psz-image",
      },
      maxServersGlobal: 1000,
      maxServersPerRegion: 1,
      heartbeatMaxAgeSeconds: 30,
    };
    const plannerA = new PostgresCapacityPlanner(pool, config);
    const plannerB = new PostgresCapacityPlanner(pool, config);
    const concurrent = await Promise.all([plannerA.planOne(), plannerB.planOne()]);
    assert.equal(concurrent.filter(result => result.status === "provisioning_intent_created").length, 1);
    assert.equal(concurrent.filter(result => result.status === "fleet_limit_reached").length, 1);

    const operations = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM provider_provisioning_operations WHERE region = $1 AND build_id = $2",
      [region, buildId],
    );
    assert.equal(operations.rows[0]?.count, 1, "concurrent planner instances must not exceed the configured regional fleet cap");

    const repeated = await plannerA.planOne();
    assert.equal(repeated.status, "fleet_limit_reached", "a later planner cycle must respect the same hard cap");
  } finally {
    await pool.query(
      "DELETE FROM provider_provisioning_operations WHERE build_id = $1",
      [buildId],
    ).catch(() => undefined);
    if (ticketIds.length > 0) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("capacity planner counts terminated servers until provider deletion is confirmed", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const buildId = "psz-termination-capacity-" + suffix;
  const region = "europe" as const;
  const serverInstanceId = randomUUID();
  const orphanServerInstanceId = randomUUID();
  const terminationOperationId = randomUUID();
  const ticketIds: string[] = [];
  try {
    await migrate(pool);
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, " +
      "current_players, status, heartbeat_token_hash) " +
      "VALUES ($1::uuid, $2, $3, $4, 27015, 10, 0, 'terminated', $5)",
      [serverInstanceId, "capacity-termination-" + suffix, region, buildId, "a".repeat(64)],
    );
    await pool.query(
      "INSERT INTO provider_operations " +
      "(operation_id, server_instance_id, provider_server_id, operation_type, status) " +
      "VALUES ($1::uuid, $2::uuid, $3, 'terminate_server', 'pending')",
      [terminationOperationId, serverInstanceId, "capacity-termination-" + suffix],
    );
    for (let index = 0; index < 10; index += 1) {
      const ticketId = randomUUID();
      ticketIds.push(ticketId);
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, $4, 'mutation-wars', $5, clock_timestamp() + INTERVAL '1 hour')",
        [ticketId, "capacity-termination-" + suffix + "-" + index, randomUUID(), region, buildId],
      );
    }
    const planner = new PostgresCapacityPlanner(pool, {
      region,
      buildId,
      spec: {
        region, buildId, gamePort: 27015, maxPlayers: 10,
        machineType: "trusted-small", imageId: "trusted-psz-image",
      },
      maxServersGlobal: 1000,
      maxServersPerRegion: 1,
      heartbeatMaxAgeSeconds: 30,
    });
    const blocked = await planner.planOne();
    assert.equal(blocked.status, "fleet_limit_reached",
      "a terminated registry row with an unconfirmed provider deletion must still consume regional capacity");
    const provisioning = await pool.query(
      "SELECT 1 FROM provider_provisioning_operations WHERE region = $1 AND build_id = $2",
      [region, buildId],
    );
    assert.equal(provisioning.rowCount, 0, "planner must not provision a replacement before provider deletion is confirmed");

    await pool.query(
      "UPDATE provider_operations SET status = 'completed', completed_at = clock_timestamp() WHERE operation_id = $1",
      [terminationOperationId],
    );
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, " +
      "current_players, status, heartbeat_token_hash) " +
      "VALUES ($1::uuid, $2, $3, $4, 27015, 10, 0, 'terminated', $5)",
      [orphanServerInstanceId, "capacity-orphan-termination-" + suffix, region, buildId, "b".repeat(64)],
    );
    const orphanStillConsumesCapacity = await planner.planOne();
    assert.equal(orphanStillConsumesCapacity.status, "fleet_limit_reached",
      "a legacy terminated server without a completion record must not be assumed deleted");
    await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1", [orphanServerInstanceId]);
    const afterConfirmedDeletion = await planner.planOne();
    assert.equal(afterConfirmedDeletion.status, "provisioning_intent_created",
      "capacity is released only after the provider termination operation is confirmed completed");
  } finally {
    await pool.query("DELETE FROM provider_operations WHERE operation_id = $1", [terminationOperationId]).catch(() => undefined);
    await pool.query("DELETE FROM server_instances WHERE server_instance_id = ANY($1::uuid[])", [[serverInstanceId, orphanServerInstanceId]]).catch(() => undefined);
    await pool.query(
      "DELETE FROM provider_provisioning_operations WHERE region = $1 AND build_id = $2",
      [region, buildId],
    ).catch(() => undefined);
    if (ticketIds.length > 0) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.end();
  }
});
