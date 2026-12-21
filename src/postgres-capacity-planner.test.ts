import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresCapacityPlanner } from "./postgres-capacity-planner.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";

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
        "VALUES ($1::uuid, $2, $3, $4, 'containment', $5, clock_timestamp() + INTERVAL '1 hour')",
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
    assert.equal(concurrent.find(result => result.status === "provisioning_intent_created")?.demandMatches, 2,
      "the planner must count waiting tickets in the current containment playlist");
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


test("capacity accounting reserves uncertain dead-letter resources but excludes failures before provider create", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const buildId = "psz-uncertain-capacity-" + suffix;
  const region = "africa" as const;
  const ticketIds: string[] = [];
  const operationIds: string[] = [];
  const spec = {
    region, buildId, gamePort: 27016, maxPlayers: 10,
    machineType: "trusted-small", imageId: "trusted-psz-image",
  };
  async function insertDeadLetter(resourceMayExist: boolean): Promise<string> {
    const operationId = randomUUID();
    operationIds.push(operationId);
    await pool.query(
      "INSERT INTO provider_provisioning_operations " +
      "(operation_id, idempotency_key, immutable_spec, region, build_id, game_port, max_players, status, resource_may_exist, last_error_code) " +
      "VALUES ($1::uuid, $2::uuid, $3::jsonb, $4, $5, $6, $7, 'dead_letter', $8, 'provider_ambiguous_resource')",
      [operationId, randomUUID(), JSON.stringify(spec), region, buildId, spec.gamePort, spec.maxPlayers, resourceMayExist],
    );
    return operationId;
  }
  try {
    await migrate(pool);
    for (let index = 0; index < 30; index += 1) {
      const ticketId = randomUUID();
      ticketIds.push(ticketId);
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3::uuid, $4, 'containment', $5, clock_timestamp() + INTERVAL '1 hour')",
        [ticketId, "uncertain-capacity-" + suffix + "-" + index, randomUUID(), region, buildId],
      );
    }
    await insertDeadLetter(false);
    const planner = new PostgresCapacityPlanner(pool, {
      region, buildId, spec, maxServersGlobal: 1000, maxServersPerRegion: 1,
      heartbeatMaxAgeSeconds: 30,
    });
    const first = await planner.planOne();
    assert.equal(first.status, "provisioning_intent_created",
      "a dead-letter operation that failed before provider create must not consume capacity");
    if (first.status !== "provisioning_intent_created") throw new Error("Expected the first provisioning intent.");

    await insertDeadLetter(true);
    const second = await planner.planOne();
    assert.equal(second.status, "fleet_limit_reached",
      "a dead-letter operation with an uncertain external resource must reserve a fleet slot");
    if (second.status === "fleet_limit_reached") {
      assert.equal(second.inFlightIntents, first.inFlightIntents + 2,
        "the newly created active intent and uncertain dead-letter resource must both be counted");
      assert.equal(second.fleetServers, first.fleetServers + 1,
        "the uncertain resource must consume exactly one additional global fleet slot");
    }
  } finally {
    await pool.query("DELETE FROM provider_provisioning_operations WHERE build_id = $1", [buildId]).catch(() => undefined);
    if (ticketIds.length) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("capacity remains reserved until provider termination confirmation is persisted", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const buildId = "psz-termination-capacity-" + suffix;
  const region = "asia" as const;
  const providerServerId = "capacity-provider-" + suffix;
  const registry = new PostgresDedicatedServerRegistry(pool);
  let serverInstanceId: string | undefined;
  const ticketIds: string[] = [];
  try {
    await migrate(pool);
    const registered = await registry.provision({
      registrationRequestId: randomUUID(),
      providerServerId,
      region,
      buildId,
      gamePort: 27017,
      maxPlayers: 10,
      heartbeatToken: "pszsrv_" + "C".repeat(43),
      admissionCredential: "pszproc_" + "D".repeat(43),
    });
    if (typeof registered === "string") throw new Error("Expected capacity fixture server registration.");
    serverInstanceId = registered.serverInstanceId;
    await pool.query(
      "UPDATE server_instances SET status = 'terminated', heartbeat_token_hash = repeat('a', 64), " +
      "admission_credential_hash = NULL WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    const operationId = randomUUID();
    await pool.query(
      "INSERT INTO provider_operations (operation_id, server_instance_id, provider_server_id, operation_type) " +
      "VALUES ($1::uuid, $2::uuid, $3, 'terminate_server')",
      [operationId, serverInstanceId, providerServerId],
    );

    for (let index = 0; index < 10; index += 1) {
      const ticketId = randomUUID();
      ticketIds.push(ticketId);
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3::uuid, $4, 'containment', $5, clock_timestamp() + INTERVAL '1 hour')",
        [ticketId, "termination-capacity-" + suffix + "-" + index, randomUUID(), region, buildId],
      );
    }

    const planner = new PostgresCapacityPlanner(pool, {
      region,
      buildId,
      spec: { region, buildId, gamePort: 27017, maxPlayers: 10, machineType: "trusted-small", imageId: "trusted-psz-image" },
      maxServersGlobal: 1000,
      maxServersPerRegion: 1,
      heartbeatMaxAgeSeconds: 30,
    });

    const beforeConfirmation = await planner.planOne();
    assert.equal(beforeConfirmation.status, "fleet_limit_reached",
      "a locally terminated server must continue consuming capacity while provider deletion is unconfirmed");
    if (beforeConfirmation.status !== "fleet_limit_reached") {
      throw new Error("Expected the unconfirmed provider termination to retain its fleet slot.");
    }

    await pool.query(
      "UPDATE provider_operations SET status = 'completed', completed_at = clock_timestamp(), " +
      "provider_confirmation_status = 'terminated', provider_confirmation_id = 'provider-confirmed-" + suffix + "', " +
      "provider_confirmed_at = clock_timestamp() WHERE operation_id = $1::uuid",
      [operationId],
    );

    const afterConfirmation = await planner.planOne();
    assert.equal(afterConfirmation.status, "provisioning_intent_created",
      "a confirmed provider deletion releases the fleet slot for new demand");
    if (afterConfirmation.status !== "provisioning_intent_created") {
      throw new Error("Expected new demand to use the confirmed termination's freed slot.");
    }
    assert.equal(afterConfirmation.fleetServers, beforeConfirmation.fleetServers,
      "the freed server slot should be reused by exactly one new provisioning intent");
  } finally {
    await pool.query("DELETE FROM provider_provisioning_operations WHERE build_id = $1", [buildId]).catch(() => undefined);
    await pool.query("DELETE FROM provider_operations WHERE provider_server_id = $1", [providerServerId]).catch(() => undefined);
    if (serverInstanceId) {
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1::uuid", [serverInstanceId]).catch(() => undefined);
    }
    if (ticketIds.length) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.end();
  }
});
