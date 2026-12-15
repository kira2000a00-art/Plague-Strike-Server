import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresSteamAccountStore } from "./postgres-steam-account-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL Steam account store creates once and resolves concurrent/repeated logins", { skip: !databaseUrl }, async () => {
  const schema = "psz_steam_auth_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({ connectionString: databaseUrl, max: 8, options: "-c search_path=" + schema });
  try {
    for (const name of [
      "001_admission_store.sql",
      "004_match_allocations.sql",
      "005_account_platform_identities.sql",
      "006_account_identity_linking.sql",
      "009_account_sessions.sql",
      "011_canonical_accounts.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }
    const store = new PostgresSteamAccountStore(pool);
    const steamId = "76561198000000001";
    const first = await store.findOrCreateSteamAccount({ proposedAccountId: randomUUID(), steamId });
    assert.equal(first.created, true);
    const second = await store.findOrCreateSteamAccount({ proposedAccountId: randomUUID(), steamId });
    assert.deepEqual(second, { accountId: first.accountId, created: false });

    const concurrent = await Promise.all([
      store.findOrCreateSteamAccount({ proposedAccountId: randomUUID(), steamId: "76561198000000002" }),
      store.findOrCreateSteamAccount({ proposedAccountId: randomUUID(), steamId: "76561198000000002" }),
    ]);
    assert.equal(concurrent[0]?.accountId, concurrent[1]?.accountId);
    assert.equal(concurrent.filter(x => x.created).length, 1);

    const accountRows = await pool.query("SELECT account_id FROM accounts ORDER BY account_id");
    assert.equal(accountRows.rowCount, 2);
    const identityRows = await pool.query("SELECT provider, provider_subject, account_id FROM account_platform_identities");
    assert.equal(identityRows.rowCount, 2);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
