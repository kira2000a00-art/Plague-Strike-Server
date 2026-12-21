import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool, type QueryResult } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL?.trim();

interface IndexRow {
  index_name: string;
  predicate: string | null;
  definition: string;
}

test("PostgreSQL 19: challenge retention indexes cover consumed and unconsumed rows", {
  skip: !databaseUrl,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = "psz_retention_indexes_" + randomUUID().replaceAll("-", "");
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
      max: 1,
    });

    for (const path of [
      "../migrations/006_account_identity_linking.sql",
      "../migrations/019_mobile_auth_challenges.sql",
      "../migrations/020_account_identity_unlinking.sql",
      "../migrations/058_account_identity_link_challenge_retention.sql",
      "../migrations/059_mobile_and_unlink_challenge_retention.sql",
    ]) {
      await pool.query(await readFile(new URL(path, import.meta.url), "utf8"));
    }

    const expected = [
      {
        table: "account_identity_link_challenges",
        full: "account_identity_link_challenges_retention_idx",
        partial: "account_identity_link_challenges_expiry_idx",
      },
      {
        table: "mobile_auth_challenges",
        full: "mobile_auth_challenges_retention_idx",
        partial: "mobile_auth_challenges_expiry_idx",
      },
      {
        table: "account_identity_unlink_challenges",
        full: "account_identity_unlink_challenges_retention_idx",
        partial: "account_identity_unlink_challenges_expiry_idx",
      },
    ];

    for (const item of expected) {
      const queryResult: QueryResult<IndexRow> = await pool.query<IndexRow>(
        "SELECT index_class.relname AS index_name, pg_get_expr(index_data.indpred, index_data.indrelid) AS predicate, " +
        "pg_get_indexdef(index_data.indexrelid) AS definition " +
        "FROM pg_index AS index_data JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid " +
        "WHERE index_data.indrelid = $1::regclass",
        [item.table],
      );
      const fullIndex: IndexRow | undefined = queryResult.rows.find(
        (candidate: IndexRow) => candidate.index_name === item.full,
      );
      assert.ok(fullIndex, `${item.table} must have a full retention index`);
      assert.equal(fullIndex.predicate, null, `${item.table} retention index must include consumed rows`);
      assert.match(fullIndex.definition, /\(expires_at\)/);
      const partialIndex: IndexRow | undefined = queryResult.rows.find(
        (candidate: IndexRow) => candidate.index_name === item.partial,
      );
      assert.ok(partialIndex, `${item.table} existing partial index must remain`);
      assert.notEqual(partialIndex.predicate, null, `${item.table} active-challenge index must remain partial`);
    }
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});


test("PostgreSQL 19: dedicated-server maintenance indexes cover every stale-server branch", {
  skip: !databaseUrl,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = "psz_server_maintenance_indexes_" + randomUUID().replaceAll("-", "");
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
      max: 1,
    });

    for (const path of [
      "../migrations/014_dedicated_server_registry.sql",
      "../migrations/060_server_instance_maintenance_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL(path, import.meta.url), "utf8"));
    }

    const queryResult: QueryResult<IndexRow> = await pool.query<IndexRow>(
      "SELECT index_class.relname AS index_name, pg_get_expr(index_data.indpred, index_data.indrelid) AS predicate, " +
      "pg_get_indexdef(index_data.indexrelid) AS definition " +
      "FROM pg_index AS index_data JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid " +
      "WHERE index_data.indrelid = 'server_instances'::regclass",
    );
    const heartbeatIndex: IndexRow | undefined = queryResult.rows.find(
      (candidate: IndexRow) => candidate.index_name === "server_instances_heartbeat_expiry_idx",
    );
    assert.ok(heartbeatIndex, "heartbeat maintenance index must exist");
    assert.match(heartbeatIndex.definition, /\(last_heartbeat_at\)/);
    for (const status of ["starting", "ready", "allocated", "in_match", "draining", "unhealthy"]) {
      assert.ok(heartbeatIndex.predicate?.includes(status), `heartbeat index must cover ${status}`);
    }

    const provisioningIndex: IndexRow | undefined = queryResult.rows.find(
      (candidate: IndexRow) => candidate.index_name === "server_instances_provisioning_expiry_idx",
    );
    assert.ok(provisioningIndex, "provisioning timeout index must exist");
    assert.match(provisioningIndex.definition, /\(created_at\)/);
    assert.ok(provisioningIndex.predicate?.includes("provisioning"));
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
