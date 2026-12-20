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


test("capacity planner counts only dead-letter provisioning intents with a possible external resource", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const region = "middle_east" as const;
  const buildId = "psz-ambiguous-capacity-" + suffix;
  const uncertainOperationId = randomUUID();
  const noResourceOperationId = randomUUID();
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
        [ticketId, "capacity-ambiguous-" + suffix + "-" + index, randomUUID(), region, buildId],
      );
    }
    const immutableSpec = JSON.stringify({
      region, buildId, gamePort: 27015, maxPlayers: 10,
      machineType: "trusted-small", imageId: "trusted-psz-image",
    });
    await pool.query(
      "INSERT INTO provider_provisioning_operations " +
      "(operation_id, idempotency_key, immutable_spec, region, build_id, game_port, max_players, status, resource_may_exist) " +
      "VALUES ($1::uuid, $2::uuid, $3::jsonb, $4, $5, 27015, 10, 'dead_letter', TRUE), " +
      "($6::uuid, $7::uuid, $3::jsonb, $4, $5, 27015, 10, 'dead_letter', FALSE)",
      [uncertainOperationId, randomUUID(), immutableSpec, region, buildId,
        noResourceOperationId, randomUUID()],
    );

    const planner = new PostgresCapacityPlanner(pool, {
      region,
      buildId,
      spec: {
        region, buildId, gamePort: 27015, maxPlayers: 10,
        machineType: "trusted-small", imageId: "trusted-psz-image",
      },
      maxServersGlobal: 100,
      maxServersPerRegion: 1,
      heartbeatMaxAgeSeconds: 30,
    });
    const blocked = await planner.planOne();
    assert.equal(blocked.status, "fleet_limit_reached",
      "a dead-lettered operation with an ambiguous provider create outcome must continue consuming fleet capacity");

    await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [uncertainOperationId]);
    const allowed = await planner.planOne();
    assert.equal(allowed.status, "provisioning_intent_created",
      "a dead-lettered operation known not to have reached provider create must not consume a VPS slot");
  } finally {
    await pool.query(
      "DELETE FROM provider_provisioning_operations WHERE operation_id = ANY($1::uuid[])",
      [[uncertainOperationId, noResourceOperationId]],
    ).catch(() => undefined);
    if (ticketIds.length > 0) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.query(
      "DELETE FROM provider_provisioning_operations WHERE region = $1 AND build_id = $2",
      [region, buildId],
    ).catch(() => undefined);
    await pool.end();
  }
});
