import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";

const databaseUrl = process.env.DATABASE_URL;

test("provider worker registry tracks concurrent workers, heartbeats, stale instances and graceful shutdown", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const registry = new PostgresProviderWorkerRegistry(pool, 30);
  const workerA = randomUUID();
  const workerB = randomUUID();
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));
    await runMigrations(pool, migrations, "up");

    await Promise.all([registry.start(workerA), registry.start(workerB)]);
    assert.deepEqual(await registry.getSummary(), {
      activeWorkers: 2, staleWorkers: 0, stoppedWorkers: 0,
      oldestHeartbeatAgeSeconds: 0, heartbeatMaxAgeSeconds: 30,
    });
    await registry.heartbeat(workerA, "healthy");
    await pool.query(
      "UPDATE provider_worker_instances SET last_seen_at = clock_timestamp() - INTERVAL '60 seconds' WHERE worker_id = $1::uuid",
      [workerB],
    );
    assert.deepEqual(await registry.getSummary(), {
      activeWorkers: 1, staleWorkers: 1, stoppedWorkers: 0,
      oldestHeartbeatAgeSeconds: 60, heartbeatMaxAgeSeconds: 30,
    });
    await registry.stop(workerA);
    assert.deepEqual(await registry.getSummary(), {
      activeWorkers: 0, staleWorkers: 1, stoppedWorkers: 1,
      oldestHeartbeatAgeSeconds: 60, heartbeatMaxAgeSeconds: 30,
    });
    await assert.rejects(() => registry.heartbeat(workerA), /not active/);
    await assert.rejects(() => registry.start(workerA), /already registered/);
  } finally {
    await pool.query("DELETE FROM provider_worker_instances WHERE worker_id = ANY($1::uuid[])", [[workerA, workerB]]).catch(() => undefined);
    await pool.end();
  }
});
