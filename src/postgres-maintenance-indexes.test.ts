import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL?.trim();

test("PostgreSQL 19: account-link challenge retention has an unfiltered expiry index", {
  skip: !databaseUrl,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = "psz_retention_index_" + randomUUID().replaceAll("-", "");
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    const base = await readFile(new URL("../migrations/006_account_identity_linking.sql", import.meta.url), "utf8");
    const retention = await readFile(new URL("../migrations/058_account_identity_link_challenge_retention.sql", import.meta.url), "utf8");
    await pool.query(base);
    await pool.query(retention);

    const indexes = await pool.query<{
      index_name: string;
      predicate: string | null;
      definition: string;
    }>(
      "SELECT index_class.relname AS index_name, pg_get_expr(index_data.indpred, index_data.indrelid) AS predicate, " +
      "pg_get_indexdef(index_data.indexrelid) AS definition " +
      "FROM pg_index AS index_data JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid " +
      "WHERE index_data.indrelid = 'account_identity_link_challenges'::regclass",
    );
    const retentionIndex = indexes.rows.find(row =>
      row.index_name === "account_identity_link_challenges_retention_idx");
    assert.ok(retentionIndex, "the full retention index must exist");
    assert.equal(retentionIndex.predicate, null, "the retention index must include consumed rows");
    assert.match(retentionIndex.definition, /\(expires_at\)/);
    assert.ok(
      indexes.rows.some(row =>
        row.index_name === "account_identity_link_challenges_expiry_idx" && row.predicate !== null),
      "the pre-existing partial index must remain intact",
    );
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
