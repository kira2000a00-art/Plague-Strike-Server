import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { inspectMaintenance, runMaintenance } from "./postgres-maintenance.js";

const databaseUrl = process.env.DATABASE_URL;

test("maintenance previews and removes only records past documented retention", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const suffix = randomUUID();
  const accountId = `maintenance-test-${suffix}`;
  const staleNonce = `stale-${suffix}`;
  const freshNonce = `fresh-${suffix}`;
  const staleHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const freshHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const staleSessionId = randomUUID();
  const freshSessionId = randomUUID();
  const staleSessionHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const freshSessionHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const staleChallengeId = randomUUID();
  const freshChallengeId = randomUUID();
  const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const staleSessionCreated = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
  const staleSessionExpires = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const staleSessionAbsoluteExpires = new Date(Date.now() - 89 * 24 * 60 * 60 * 1000);
  const recent = new Date(Date.now() - 60 * 60 * 1000);
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));
    await runMigrations(pool, migrations, "up");

    await pool.query("INSERT INTO accounts (account_id) VALUES ($1)", [accountId]);
    await pool.query(
      "INSERT INTO service_request_nonces (principal_id, nonce, expires_at) VALUES ($1, $2, $3), ($1, $4, $5)",
      [accountId, staleNonce, old, freshNonce, new Date(Date.now() + 60 * 60 * 1000)],
    );

    await pool.query(
      "INSERT INTO steam_auth_rate_limit_buckets (client_hash, window_started_at, request_count) VALUES ($1, $2, 1), ($3, $4, 1)",
      [staleHash, old, freshHash, recent],
    );
    await pool.query(
      "INSERT INTO session_rate_limit_buckets (scope_type, scope_hash, action, window_started_at, request_count) VALUES ('client', $1, 'extend', $2, 1), ('client', $3, 'extend', $4, 1)",
      [staleHash, old, freshHash, recent],
    );
    await pool.query(
      "INSERT INTO account_link_rate_limit_buckets (scope_type, scope_hash, action, window_started_at, request_count) VALUES ('client', $1, 'start', $2, 1), ('client', $3, 'start', $4, 1)",
      [staleHash, old, freshHash, recent],
    );

    await pool.query(
      "INSERT INTO account_identity_link_challenges (challenge_id, token_hash, account_id, session_binding_hash, provider, created_at, expires_at) " +
      "VALUES ($1, $2, $3, $4, 'steam', $5, $6), ($7, $8, $3, $4, 'steam', $9, $10)",
      [staleChallengeId, randomBytes(32), accountId, "a".repeat(64), old, new Date(Date.now() - 80 * 24 * 60 * 60 * 1000),
        freshChallengeId, randomBytes(32), recent, new Date(Date.now() + 60 * 60 * 1000)],
    );

    await pool.query(
      "INSERT INTO account_sessions (id, account_id, token_hash, created_at, expires_at, absolute_expires_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6), ($7, $2, $8, $9, $10, $11)",
      [staleSessionId, accountId, staleSessionHash, staleSessionCreated, staleSessionExpires, staleSessionAbsoluteExpires,
        freshSessionId, freshSessionHash, recent, new Date(Date.now() + 60 * 60 * 1000), new Date(Date.now() + 24 * 60 * 60 * 1000)],
    );
    await pool.query(
      "INSERT INTO account_session_tokens (token_hash, session_id, issued_at) VALUES ($1, $2, $3), ($4, $5, $6)",
      [staleSessionHash, staleSessionId, staleSessionCreated, freshSessionHash, freshSessionId, recent],
    );

    const plan = await inspectMaintenance(pool);
    assert.ok(plan.find(item => item.key === "service_request_nonces")?.eligibleRows);
    assert.equal((await pool.query("SELECT 1 FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2", [accountId, staleNonce])).rowCount, 1);

    const result = await runMaintenance(pool, { batchSize: 2, maxBatchesPerTask: 10 });
    assert.ok(result.every(item => item.batches <= 10));

    assert.equal((await pool.query("SELECT 1 FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2", [accountId, staleNonce])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2", [accountId, freshNonce])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM steam_auth_rate_limit_buckets WHERE client_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM steam_auth_rate_limit_buckets WHERE client_hash = $1", [freshHash])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM session_rate_limit_buckets WHERE scope_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_link_rate_limit_buckets WHERE scope_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_identity_link_challenges WHERE challenge_id = $1", [staleChallengeId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_identity_link_challenges WHERE challenge_id = $1", [freshChallengeId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM account_sessions WHERE id = $1", [staleSessionId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_session_tokens WHERE token_hash = $1", [staleSessionHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_sessions WHERE id = $1", [freshSessionId])).rowCount, 1);
  } finally {
    await pool.query("DELETE FROM service_request_nonces WHERE principal_id = $1", [accountId]).catch(() => undefined);
    await pool.query("DELETE FROM steam_auth_rate_limit_buckets WHERE client_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM session_rate_limit_buckets WHERE scope_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM account_link_rate_limit_buckets WHERE scope_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM account_identity_link_challenges WHERE challenge_id IN ($1, $2)", [staleChallengeId, freshChallengeId]).catch(() => undefined);
    await pool.query("DELETE FROM account_sessions WHERE id IN ($1, $2)", [staleSessionId, freshSessionId]).catch(() => undefined);
    await pool.query("DELETE FROM accounts WHERE account_id = $1", [accountId]).catch(() => undefined);
    await pool.end();
  }
});
