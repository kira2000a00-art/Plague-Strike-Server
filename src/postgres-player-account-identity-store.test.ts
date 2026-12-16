import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresPlayerAccountIdentityStore } from "./postgres-player-account-identity-store.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL player identity store resolves only explicitly linked Steam, Apple and Google admission identities",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_identity_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 3,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "005_account_platform_identities.sql",
        "006_account_identity_linking.sql",
        "007_account_link_provider_binding.sql",
        "018_mobile_identity_providers.sql",
      ]) {
        const migration = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
        await pool.query(migration);
      }
      const store = new PostgresPlayerAccountIdentityStore(pool);

      assert.equal(await store.findAccount("steam", "76561198000000001"), null);
      await pool.query(
        "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
        "VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)",
        [
          "steam", "76561198000000001", "psz-account-1",
          "apple", "apple-subject-123", "psz-account-2",
          "google", "google-subject-456", "psz-account-3",
        ],
      );

      assert.equal(await store.findAccount("steam", "76561198000000001"), "psz-account-1");
      assert.equal(await store.findAccount("eos", "76561198000000001"), null);
      assert.deepEqual(await store.findIdentityForAccount("psz-account-1", "steam"), {
        provider: "steam",
        providerSubject: "76561198000000001",
      });
      assert.deepEqual(await store.findIdentityForAccount("psz-account-2", "apple"), {
        provider: "apple",
        providerSubject: "apple-subject-123",
      });
      assert.deepEqual(await store.findIdentityForAccount("psz-account-3", "google"), {
        provider: "google",
        providerSubject: "google-subject-456",
      });
      assert.equal(await store.findIdentityForAccount("psz-account-2", "steam"), null);
      assert.equal(await store.findIdentityForAccount("psz-account-missing", "apple"), null);
      assert.equal(await store.findAccount("steam", "76561198000000002"), null);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
