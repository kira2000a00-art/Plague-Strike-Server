import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL?.trim();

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
      const indexes = await pool.query<{
        index_name: string;
        predicate: string | null;
        definition: string;
      }>(
        "SELECT index_class.relname AS index_name, pg_get_expr(index_data.indpred, index_data.indrelid) AS predicate, " +
        "pg_get_indexdef(index_data.indexrelid) AS definition " +
        "FROM pg_index AS index_data JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid " +
        "WHERE index_data.indrelid = $1::regclass",
        [item.table],
      );
      const full = indexes.rows.find(row => row.index_name === item.full);
      assert.ok(full, `${item.table} must have a full retention index`);
      assert.equal(full.predicate, null, `${item.table} retention index must include consumed rows`);
      assert.match(full.definition, /\(expires_at\)/);
      const partial = indexes.rows.find(row => row.index_name === item.partial);
      assert.ok(partial, `${item.table} existing partial index must remain`);
      assert.notEqual(partial.predicate, null, `${item.table} active-challenge index must remain partial`);
    }
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
