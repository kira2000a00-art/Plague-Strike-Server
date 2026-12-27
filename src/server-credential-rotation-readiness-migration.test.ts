import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";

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
      "operation_id UUID PRIMARY KEY, target_process_generation BIGINT NOT NULL, " +
      "phase TEXT NOT NULL, status TEXT NOT NULL, worker_id UUID, locked_by UUID, " +
      "lease_epoch BIGINT NOT NULL, locked_until TIMESTAMPTZ, " +
      "helper_inspection_id TEXT, helper_inspection_heartbeat_sequence BIGINT, " +
      "helper_inspection_ready_heartbeat_sequence BIGINT, updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())",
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
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
