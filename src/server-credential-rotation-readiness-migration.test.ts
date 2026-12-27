import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresServerCredentialRotationOperationWorkerStore } from "./postgres-server-credential-rotation-operation-worker-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL 19 enforces strictly increasing post-inspection ready heartbeat markers under a live lease", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_rotation_readiness_guard_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    options: "-c search_path=" + schema,
  });

  try {
    await pool.query(
      "CREATE TABLE server_credential_rotation_operations (" +
      "operation_id UUID PRIMARY KEY, server_instance_id UUID, target_process_generation BIGINT NOT NULL, " +
      "phase TEXT NOT NULL, status TEXT NOT NULL, worker_id UUID, locked_by UUID, " +
      "lease_epoch BIGINT NOT NULL, locked_until TIMESTAMPTZ, ready_at TIMESTAMPTZ, " +
      "helper_inspection_id TEXT, helper_inspection_heartbeat_sequence BIGINT, " +
      "helper_inspection_target_generation BIGINT, helper_inspection_observed_generation BIGINT, " +
      "helper_inspection_process_state TEXT, helper_inspection_healthy BOOLEAN, " +
      "updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
    );
    await pool.query(
      "CREATE TABLE server_instances (" +
      "server_instance_id UUID PRIMARY KEY, status TEXT NOT NULL, process_generation BIGINT NOT NULL, " +
      "heartbeat_sequence BIGINT NOT NULL, current_players INTEGER NOT NULL, " +
      "updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
    );
    for (const name of [
      "063_server_credential_rotation_ready_heartbeat.sql",
      "064_server_credential_rotation_latest_ready_heartbeat.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const operationId = randomUUID();
    const workerId = randomUUID();
    const leaseId = randomUUID();
    await pool.query(
      "INSERT INTO server_credential_rotation_operations " +
      "(operation_id, target_process_generation, phase, status, worker_id, locked_by, lease_epoch, " +
      "locked_until, helper_inspection_id, helper_inspection_heartbeat_sequence) " +
      "VALUES ($1, 8, 'start_requested', 'processing', $2, $3, 4, " +
      "clock_timestamp() + interval '2 minutes', 'inspection-8', 19)",
      [operationId, workerId, leaseId],
    );

    await pool.query(
      "UPDATE server_credential_rotation_operations SET helper_inspection_ready_heartbeat_sequence = 20 WHERE operation_id = $1",
      [operationId],
    );
    await pool.query(
      "UPDATE server_credential_rotation_operations SET helper_inspection_ready_heartbeat_sequence = 21 WHERE operation_id = $1",
      [operationId],
    );

    await assert.rejects(
      () => pool.query(
        "UPDATE server_credential_rotation_operations SET helper_inspection_ready_heartbeat_sequence = 20 WHERE operation_id = $1",
        [operationId],
      ),
      /strictly newer post-inspection heartbeat/,
    );

    await pool.query(
      "UPDATE server_credential_rotation_operations SET locked_until = clock_timestamp() - interval '1 second' WHERE operation_id = $1",
      [operationId],
    );
    await assert.rejects(
      () => pool.query(
        "UPDATE server_credential_rotation_operations SET helper_inspection_ready_heartbeat_sequence = 22 WHERE operation_id = $1",
        [operationId],
      ),
      /unchanged live operation lease/,
    );

    const saved = await pool.query<{ helper_inspection_ready_heartbeat_sequence: string }>(
      "SELECT helper_inspection_ready_heartbeat_sequence FROM server_credential_rotation_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(saved.rows[0]?.helper_inspection_ready_heartbeat_sequence, "21");

    const serverId = randomUUID();
    const readyOperationId = randomUUID();
    const readyWorkerId = randomUUID();
    const readyLeaseId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances (server_instance_id, status, process_generation, heartbeat_sequence, current_players) " +
      "VALUES ($1, 'starting', 8, 31, 0)",
      [serverId],
    );
    await pool.query(
      "INSERT INTO server_credential_rotation_operations " +
      "(operation_id, server_instance_id, target_process_generation, phase, status, worker_id, locked_by, " +
      "lease_epoch, locked_until, helper_inspection_id, helper_inspection_heartbeat_sequence, " +
      "helper_inspection_target_generation, helper_inspection_observed_generation, " +
      "helper_inspection_process_state, helper_inspection_healthy, helper_inspection_ready_heartbeat_sequence) " +
      "VALUES ($1, $2, 8, 'start_requested', 'processing', $3, $4, 5, " +
      "clock_timestamp() + interval '2 minutes', 'inspection-ready', 30, 8, 8, 'running', TRUE, 31)",
      [readyOperationId, serverId, readyWorkerId, readyLeaseId],
    );

    const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
    const finalized = await store.finalizeReadiness({
      operationId: readyOperationId, workerId: readyWorkerId, leaseToken: readyLeaseId, leaseEpoch: 5n,
    });
    assert.equal(finalized.alreadyFinalized, false);
    const readyState = await pool.query<{ phase: string; operation_status: string; server_status: string }>(
      "SELECT operation.phase, operation.status AS operation_status, server.status AS server_status " +
      "FROM server_credential_rotation_operations operation " +
      "JOIN server_instances server USING (server_instance_id) WHERE operation.operation_id = $1",
      [readyOperationId],
    );
    assert.deepEqual(readyState.rows[0], {
      phase: "ready", operation_status: "ready", server_status: "ready",
    });
    const retried = await store.finalizeReadiness({
      operationId: readyOperationId, workerId: readyWorkerId, leaseToken: readyLeaseId, leaseEpoch: 5n,
    });
    assert.equal(retried.alreadyFinalized, true);

    const staleServerId = randomUUID();
    const staleOperationId = randomUUID();
    const staleWorkerId = randomUUID();
    const staleLeaseId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances (server_instance_id, status, process_generation, heartbeat_sequence, current_players) " +
      "VALUES ($1, 'starting', 8, 42, 0)",
      [staleServerId],
    );
    await pool.query(
      "INSERT INTO server_credential_rotation_operations " +
      "(operation_id, server_instance_id, target_process_generation, phase, status, worker_id, locked_by, " +
      "lease_epoch, locked_until, helper_inspection_id, helper_inspection_heartbeat_sequence, " +
      "helper_inspection_target_generation, helper_inspection_observed_generation, " +
      "helper_inspection_process_state, helper_inspection_healthy, helper_inspection_ready_heartbeat_sequence) " +
      "VALUES ($1, $2, 8, 'start_requested', 'processing', $3, $4, 6, " +
      "clock_timestamp() + interval '2 minutes', 'inspection-stale', 40, 8, 8, 'running', TRUE, 41)",
      [staleOperationId, staleServerId, staleWorkerId, staleLeaseId],
    );
    await assert.rejects(() => store.finalizeReadiness({
      operationId: staleOperationId, workerId: staleWorkerId, leaseToken: staleLeaseId, leaseEpoch: 6n,
    }), /Latest registry heartbeat/);
    const staleState = await pool.query<{ phase: string; operation_status: string; server_status: string }>(
      "SELECT operation.phase, operation.status AS operation_status, server.status AS server_status " +
      "FROM server_credential_rotation_operations operation " +
      "JOIN server_instances server USING (server_instance_id) WHERE operation.operation_id = $1",
      [staleOperationId],
    );
    assert.deepEqual(staleState.rows[0], {
      phase: "start_requested", operation_status: "processing", server_status: "starting",
    });

    // Exercise the serialization point shared by heartbeat() and finalizeReadiness():
    // heartbeat owns the server row first, advances its sequence, then finalization waits.
    const raceServerId = randomUUID();
    const raceOperationId = randomUUID();
    const raceWorkerId = randomUUID();
    const raceLeaseId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances (server_instance_id, status, process_generation, heartbeat_sequence, current_players) " +
      "VALUES ($1, 'starting', 8, 51, 0)",
      [raceServerId],
    );
    await pool.query(
      "INSERT INTO server_credential_rotation_operations " +
      "(operation_id, server_instance_id, target_process_generation, phase, status, worker_id, locked_by, " +
      "lease_epoch, locked_until, helper_inspection_id, helper_inspection_heartbeat_sequence, " +
      "helper_inspection_target_generation, helper_inspection_observed_generation, " +
      "helper_inspection_process_state, helper_inspection_healthy, helper_inspection_ready_heartbeat_sequence) " +
      "VALUES ($1, $2, 8, 'start_requested', 'processing', $3, $4, 7, " +
      "clock_timestamp() + interval '2 minutes', 'inspection-race', 50, 8, 8, 'running', TRUE, 51)",
      [raceOperationId, raceServerId, raceWorkerId, raceLeaseId],
    );

    const heartbeatClient = await pool.connect();
    try {
      await heartbeatClient.query("BEGIN");
      await heartbeatClient.query(
        "SELECT server_instance_id FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [raceServerId],
      );
      await heartbeatClient.query(
        "UPDATE server_instances SET heartbeat_sequence = 52, status = 'starting' WHERE server_instance_id = $1::uuid",
        [raceServerId],
      );

      const finalization = store.finalizeReadiness({
        operationId: raceOperationId, workerId: raceWorkerId, leaseToken: raceLeaseId, leaseEpoch: 7n,
      });
      let finalizerWaiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const waiting = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() " +
          "AND wait_event_type = 'Lock' AND query LIKE '%FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE%') AS waiting",
        );
        if (waiting.rows[0]?.waiting === true) {
          finalizerWaiting = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(finalizerWaiting, true, "finalizer must wait behind the heartbeat's server-row lock");
      await heartbeatClient.query("COMMIT");
      await assert.rejects(finalization, /Latest registry heartbeat/);
    } catch (error) {
      await heartbeatClient.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      heartbeatClient.release();
    }

    const raceState = await pool.query<{
      phase: string; operation_status: string; server_status: string; heartbeat_sequence: string;
    }>(
      "SELECT operation.phase, operation.status AS operation_status, server.status AS server_status, " +
      "server.heartbeat_sequence FROM server_credential_rotation_operations operation " +
      "JOIN server_instances server USING (server_instance_id) WHERE operation.operation_id = $1",
      [raceOperationId],
    );
    assert.deepEqual(raceState.rows[0], {
      phase: "start_requested", operation_status: "processing", server_status: "starting", heartbeat_sequence: "52",
    });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
