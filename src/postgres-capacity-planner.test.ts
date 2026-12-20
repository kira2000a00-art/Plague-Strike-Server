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
      maxProvisioningIntentsPerMinuteGlobal: 60,
      maxProvisioningIntentsPerMinuteRegion: 60,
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


test("capacity planner rejects unsafe provisioning rate-limit configuration", () => {
  const base = {
    region: "europe" as const,
    buildId: "psz-capacity-rate-config-test",
    spec: {
      region: "europe" as const,
      buildId: "psz-capacity-rate-config-test",
      gamePort: 27015,
      maxPlayers: 10,
      machineType: "trusted-small",
      imageId: "trusted-psz-image",
    },
    maxServersGlobal: 100,
    maxServersPerRegion: 10,
    maxProvisioningIntentsPerMinuteGlobal: 6,
    maxProvisioningIntentsPerMinuteRegion: 3,
    heartbeatMaxAgeSeconds: 30,
  };
  assert.doesNotThrow(() => new PostgresCapacityPlanner({} as Pool, base));
  assert.throws(() => new PostgresCapacityPlanner({} as Pool, {
    ...base, maxProvisioningIntentsPerMinuteGlobal: 0,
  }), /configuration is invalid/);
  assert.throws(() => new PostgresCapacityPlanner({} as Pool, {
    ...base, maxProvisioningIntentsPerMinuteGlobal: 61,
  }), /configuration is invalid/);
  assert.throws(() => new PostgresCapacityPlanner({} as Pool, {
    ...base, maxProvisioningIntentsPerMinuteRegion: 7,
  }), /configuration is invalid/);
});

test("capacity planner enforces global and regional rolling provisioning intent limits", {
  skip: !databaseUrl,
}, async t => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const scenarios = [
    { region: "europe" as const, buildId: "psz-rate-eu-a-" + suffix },
    { region: "europe" as const, buildId: "psz-rate-eu-b-" + suffix },
    { region: "asia" as const, buildId: "psz-rate-asia-a-" + suffix },
    { region: "africa" as const, buildId: "psz-rate-africa-a-" + suffix },
  ];
  const ticketIds: string[] = [];
  try {
    await migrate(pool);
    const indexes = await pool.query<{ global_index: string | null; regional_index: string | null }>(
      "SELECT to_regclass('provider_provisioning_created_at_rate_limit_idx')::text AS global_index, " +
      "to_regclass('provider_provisioning_region_created_at_rate_limit_idx')::text AS regional_index",
    );
    assert.equal(indexes.rows[0]?.global_index, "provider_provisioning_created_at_rate_limit_idx");
    assert.equal(indexes.rows[0]?.regional_index, "provider_provisioning_region_created_at_rate_limit_idx");
    const baseline = await pool.query<{ region: string; count: number }>(
      "SELECT region, COUNT(*)::int AS count FROM provider_provisioning_operations " +
      "WHERE created_at > clock_timestamp() - INTERVAL '1 minute' GROUP BY region",
    );
    const baselineGlobal = baseline.rows.reduce((total, row) => total + row.count, 0);
    const baselineByRegion = new Map(baseline.rows.map(row => [row.region, row.count]));
    if (baselineGlobal > 58 || scenarios.some(scenario => (baselineByRegion.get(scenario.region) ?? 0) > 59)) {
      t.skip("recent provisioning activity leaves insufficient headroom for an isolated rolling-window test");
      return;
    }
    const globalLimit = baselineGlobal + 2;
    const regionLimit = (region: string) => (baselineByRegion.get(region) ?? 0) + 1;
    for (const scenario of scenarios) {
      for (let index = 0; index < 10; index += 1) {
        const ticketId = randomUUID();
        ticketIds.push(ticketId);
        await pool.query(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
          "VALUES ($1::uuid, $2, $3, $4, 'mutation-wars', $5, clock_timestamp() + INTERVAL '1 hour')",
          [ticketId, "capacity-rate-" + suffix + "-" + scenario.buildId + "-" + index, randomUUID(),
            scenario.region, scenario.buildId],
        );
      }
    }
    const makePlanner = (scenario: typeof scenarios[number]) => new PostgresCapacityPlanner(pool, {
      region: scenario.region,
      buildId: scenario.buildId,
      spec: {
        region: scenario.region,
        buildId: scenario.buildId,
        gamePort: 27015,
        maxPlayers: 10,
        machineType: "trusted-small",
        imageId: "trusted-psz-image",
      },
      maxServersGlobal: 100,
      maxServersPerRegion: 10,
      maxProvisioningIntentsPerMinuteGlobal: globalLimit,
      maxProvisioningIntentsPerMinuteRegion: regionLimit(scenario.region),
      heartbeatMaxAgeSeconds: 30,
    });

    const firstEurope = await makePlanner(scenarios[0]).planOne();
    assert.equal(firstEurope.status, "provisioning_intent_created");

    const secondEurope = await makePlanner(scenarios[1]).planOne();
    assert.equal(secondEurope.status, "provisioning_rate_limited",
      "a second region/build intent must respect the regional rolling-window cap");
    if (secondEurope.status === "provisioning_rate_limited") {
      assert.equal(secondEurope.regionIntentsLastMinute, regionLimit("europe"));
      assert.equal(secondEurope.globalIntentsLastMinute, baselineGlobal + 1);
    }

    const firstAsia = await makePlanner(scenarios[2]).planOne();
    assert.equal(firstAsia.status, "provisioning_intent_created",
      "another region may provision while the global rolling-window budget remains available");

    const firstAfrica = await makePlanner(scenarios[3]).planOne();
    assert.equal(firstAfrica.status, "provisioning_rate_limited",
      "the global rolling-window cap must apply across regions and planner instances");
    if (firstAfrica.status === "provisioning_rate_limited") {
      assert.equal(firstAfrica.globalIntentsLastMinute, globalLimit);
      assert.equal(firstAfrica.regionIntentsLastMinute, baselineByRegion.get("africa") ?? 0);
    }
  } finally {
    await pool.query(
      "DELETE FROM provider_provisioning_operations WHERE build_id = ANY($1::text[])",
      [scenarios.map(scenario => scenario.buildId)],
    ).catch(() => undefined);
    if (ticketIds.length > 0) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.end();
  }
});
