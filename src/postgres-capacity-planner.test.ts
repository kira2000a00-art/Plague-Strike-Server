import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresCapacityPlanner } from "./postgres-capacity-planner.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";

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


test("capacity planner discards its client when rollback fails", async () => {
  const operationError = new Error("simulated capacity query failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("COUNT(*)::int FROM matchmaking_tickets")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in capacity planner test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const config = {
    region: "europe" as const,
    buildId: "psz-fault-test",
    spec: {
      region: "europe" as const, buildId: "psz-fault-test",
      gamePort: 27015, maxPlayers: 10,
      machineType: "trusted-small", imageId: "trusted-image",
    },
    maxServersGlobal: 10, maxServersPerRegion: 5, heartbeatMaxAgeSeconds: 30,
  };
  const planner = new PostgresCapacityPlanner(pool, config);

  await assert.rejects(planner.planOne(), error => error === operationError);
  assert.equal(releasedWith, rollbackError,
    "the client must be discarded if transaction rollback cannot be confirmed");
});

test("capacity planner normally releases its client after a successful rollback", async () => {
  const operationError = new Error("simulated capacity query failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (sql.includes("COUNT(*)::int FROM matchmaking_tickets")) throw operationError;
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL in capacity planner test: " + sql);
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const planner = new PostgresCapacityPlanner(pool, {
    region: "europe",
    buildId: "psz-fault-test",
    spec: {
      region: "europe", buildId: "psz-fault-test",
      gamePort: 27015, maxPlayers: 10,
      machineType: "trusted-small", imageId: "trusted-image",
    },
    maxServersGlobal: 10, maxServersPerRegion: 5, heartbeatMaxAgeSeconds: 30,
  });

  await assert.rejects(planner.planOne(), error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined);
});

test("capacity planner rolls back when BEGIN outcome is uncertain", async () => {
  const beginError = new Error("simulated lost BEGIN response");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") { rollbackCalls += 1; return { rows: [], rowCount: 0 }; }
      throw new Error("Unexpected SQL in capacity BEGIN test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const planner = new PostgresCapacityPlanner({ connect: async () => client } as unknown as Pool, {
    region: "europe", buildId: "begin-build",
    spec: { region: "europe", buildId: "begin-build", gamePort: 27015, maxPlayers: 10,
      machineType: "trusted-small", imageId: "trusted-image" },
    maxServersGlobal: 10, maxServersPerRegion: 5, heartbeatMaxAgeSeconds: 30,
  });
  await assert.rejects(planner.planOne(), error => error === beginError);
  assert.equal(rollbackCalls, 1);
  assert.equal(releasedWith, undefined);
});


test("capacity planner keeps terminating provider resources inside fleet caps until deletion completes", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const buildId = "psz-termination-capacity-" + suffix;
  const region = "europe" as const;
  const ticketIds: string[] = [];
  let serverInstanceId: string | undefined;
  try {
    await migrate(pool);
    for (let index = 0; index < 10; index += 1) {
      const ticketId = randomUUID();
      ticketIds.push(ticketId);
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, $4, 'mutation-wars', $5, clock_timestamp() + INTERVAL '1 hour')",
        [ticketId, "termination-capacity-" + suffix + "-" + index, randomUUID(), region, buildId],
      );
    }

    const registry = new PostgresDedicatedServerRegistry(pool);
    const provisioned = await registry.provision({
      registrationRequestId: randomUUID(),
      providerServerId: "termination-capacity-" + suffix,
      region,
      buildId,
      gamePort: 27015,
      maxPlayers: 10,
      heartbeatToken: "pszsrv_" + "R".repeat(43),
      admissionCredential: "pszproc_" + "S".repeat(43),
    });
    if (typeof provisioned === "string") throw new Error("Expected a registered server.");
    serverInstanceId = provisioned.serverInstanceId;
    assert.equal(await registry.markDraining(serverInstanceId), "draining");
    const termination = await registry.markTerminated(serverInstanceId);
    if (typeof termination === "string") throw new Error("Expected a durable termination operation.");
    assert.equal(termination.status, "termination_queued");

    const planner = new PostgresCapacityPlanner(pool, {
      region,
      buildId,
      spec: {
        region, buildId, gamePort: 27015, maxPlayers: 10,
        machineType: "trusted-small", imageId: "trusted-psz-image",
      },
      maxServersGlobal: 10,
      maxServersPerRegion: 1,
      heartbeatMaxAgeSeconds: 30,
    });

    const whileTerminationPending = await planner.planOne();
    if (whileTerminationPending.status !== "fleet_limit_reached") {
      throw new Error("A server with pending provider termination must still count against the fleet cap.");
    }
    assert.equal(whileTerminationPending.fleetServers, 1);

    await pool.query(
      "UPDATE provider_operations SET status = 'completed', completed_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL " +
      "WHERE operation_id = $1::uuid AND status = 'pending'",
      [termination.operationId],
    );
    const afterTerminationCompleted = await planner.planOne();
    assert.equal(afterTerminationCompleted.status, "provisioning_intent_created",
      "capacity may be reused only after provider termination is acknowledged");
  } finally {
    await pool.query("DELETE FROM provider_provisioning_operations WHERE build_id = $1", [buildId]).catch(() => undefined);
    if (serverInstanceId) {
      await pool.query("DELETE FROM provider_operations WHERE server_instance_id = $1::uuid", [serverInstanceId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1::uuid", [serverInstanceId]).catch(() => undefined);
    }
    if (ticketIds.length) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [ticketIds]).catch(() => undefined);
    }
    await pool.end();
  }
});
