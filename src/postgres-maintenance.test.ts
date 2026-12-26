import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { inspectDedicatedServerMaintenance, inspectMaintenance, runDedicatedServerMaintenance, runMaintenance } from "./postgres-maintenance.js";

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
  const staleUnlinkChallengeId = randomUUID();
  const freshUnlinkChallengeId = randomUUID();
  const staleMobileChallengeId = randomUUID();
  const freshMobileChallengeId = randomUUID();
  const staleSteamOpenIdChallengeId = randomUUID();
  const freshSteamOpenIdChallengeId = randomUUID();
  const staleSteamOpenIdNonce = `stale-steam-openid-${suffix}`;
  const freshSteamOpenIdNonce = `fresh-steam-openid-${suffix}`;
  const staleAgentPairingChallengeId = randomUUID();
  const freshAgentPairingChallengeId = randomUUID();
  const staleAgentPairingDigest = randomBytes(32);
  const freshAgentPairingDigest = randomBytes(32);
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

    const staleDrainingServerId = randomUUID();
    const staleProvisioningServerId = randomUUID();
    const freshReadyServerId = randomUUID();
    const freshProvisioningServerId = randomUUID();
    const staleHeartbeat = new Date(Date.now() - 60_000);
    const oldProvisioning = new Date(Date.now() - 600_000);
    const recentProvisioning = new Date(Date.now() - 60_000);
    const freshHeartbeat = new Date(Date.now() - 5_000);
    await pool.query(
      "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash) " +
      "VALUES ($1, $2, 'europe', 'test-build', 7777, 16, 'draining', 1, $3, $4), " +
      "($5, $6, 'europe', 'test-build', 7778, 16, 'provisioning', -1, NULL, $7), " +
      "($8, $9, 'europe', 'test-build', 7779, 16, 'ready', 1, $10, $11), " +
      "($12, $13, 'europe', 'test-build', 7780, 16, 'provisioning', -1, NULL, $14)",
      [staleDrainingServerId, "maintenance-draining-" + suffix, staleHeartbeat, "1".repeat(64),
        staleProvisioningServerId, "maintenance-provisioning-" + suffix, "2".repeat(64),
        freshReadyServerId, "maintenance-ready-" + suffix, freshHeartbeat, "3".repeat(64),
        freshProvisioningServerId, "maintenance-provisioning-fresh-" + suffix, "4".repeat(64)],
    );
    await pool.query(
      "UPDATE server_instances SET created_at = $2 WHERE server_instance_id = $1",
      [staleProvisioningServerId, oldProvisioning],
    );
    await pool.query(
      "UPDATE server_instances SET created_at = $2 WHERE server_instance_id = $1",
      [freshProvisioningServerId, recentProvisioning],
    );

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
      "INSERT INTO community_agent_rate_limit_buckets (scope_type, scope_hash, action, window_started_at, request_count) VALUES ('client', $1, 'poll', $2, 1), ('client', $3, 'poll', $4, 1)",
      [staleHash, old, freshHash, recent],
    );

    await pool.query(
      "INSERT INTO account_identity_link_challenges (challenge_id, token_hash, account_id, session_binding_hash, provider, created_at, expires_at) " +
      "VALUES ($1, $2, $3, $4, 'steam', $5, $6), ($7, $8, $3, $4, 'steam', $9, $10)",
      [staleChallengeId, randomBytes(32), accountId, "a".repeat(64), old, new Date(Date.now() - 80 * 24 * 60 * 60 * 1000),
        freshChallengeId, randomBytes(32), recent, new Date(Date.now() + 60 * 60 * 1000)],
    );

    await pool.query(
      "INSERT INTO account_identity_unlink_challenges (challenge_id, token_hash, account_id, session_binding_hash, provider, created_at, expires_at) " +
      "VALUES ($1, $2, $3, $4, 'steam', $5, $6), ($7, $8, $3, $4, 'steam', $9, $10)",
      [staleUnlinkChallengeId, randomBytes(32), accountId, "b".repeat(64), old,
        new Date(Date.now() - 80 * 24 * 60 * 60 * 1000),
        freshUnlinkChallengeId, randomBytes(32), recent, new Date(Date.now() + 60 * 60 * 1000)],
    );

    await pool.query(
      "INSERT INTO community_agent_pairing_challenges (challenge_id, code_digest, account_id, server_label, created_at, expires_at) " +
      "VALUES ($1, $2, $3, 'stale-test', $4, $5), ($6, $7, $3, 'fresh-test', $8, $9)",
      [staleAgentPairingChallengeId, staleAgentPairingDigest, accountId, old,
        new Date(Date.now() - 80 * 24 * 60 * 60 * 1000),
        freshAgentPairingChallengeId, freshAgentPairingDigest, recent,
        new Date(Date.now() + 60 * 60 * 1000)],
    );

    await pool.query(
      "INSERT INTO mobile_auth_challenges (challenge_id, provider, nonce, created_at, expires_at) " +
      "VALUES ($1, 'apple', $2, $3, $4), ($5, 'google', $6, $7, $8)",
      [
        staleMobileChallengeId,
        "A".repeat(43),
        old,
        new Date(old.getTime() + 5 * 60 * 1000),
        freshMobileChallengeId,
        "B".repeat(43),
        recent,
        new Date(recent.getTime() + 5 * 60 * 1000),
      ],
    );

    await pool.query(
      "INSERT INTO steam_openid_login_challenges (challenge_id, state_hash, return_to, realm, created_at, expires_at) " +
      "VALUES ($1, $2, 'https://api.example/v1/auth/steam/openid/callback', 'https://api.example/', $3, $4), " +
      "($5, $6, 'https://api.example/v1/auth/steam/openid/callback', 'https://api.example/', $7, $8)",
      [staleSteamOpenIdChallengeId, randomBytes(32).toString("hex"), old,
        new Date(old.getTime() + 5 * 60 * 1000),
        freshSteamOpenIdChallengeId, randomBytes(32).toString("hex"), recent,
        new Date(recent.getTime() + 5 * 60 * 1000)],
    );
    await pool.query(
      "INSERT INTO steam_openid_response_nonces (response_nonce, expires_at) VALUES ($1, $2), ($3, $4)",
      [staleSteamOpenIdNonce, old, freshSteamOpenIdNonce, new Date(Date.now() + 60 * 60 * 1000)],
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
    assert.equal(plan.find(item => item.key === "community_agent_rate_limit_buckets")?.eligibleRows, "1");
    assert.equal(plan.find(item => item.key === "mobile_auth_challenges")?.eligibleRows, "1");
    assert.equal(plan.find(item => item.key === "steam_openid_login_challenges")?.eligibleRows, "1");
    assert.equal(plan.find(item => item.key === "steam_openid_response_nonces")?.eligibleRows, "1");
    assert.equal(plan.find(item => item.key === "community_agent_pairing_challenges")?.eligibleRows, "1");
    const serverPlan = await inspectDedicatedServerMaintenance(pool, 30, 300);
    assert.equal(serverPlan.eligibleServers, "2");
    assert.equal((await pool.query("SELECT 1 FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2", [accountId, staleNonce])).rowCount, 1);

    const result = await runMaintenance(pool, { batchSize: 2, maxBatchesPerTask: 10 });
    assert.ok(result.every(item => item.batches <= 10));
    const serverResult = await runDedicatedServerMaintenance(pool, { staleAfterSeconds: 30, provisioningTimeoutSeconds: 300, limit: 10 });
    assert.equal(serverResult.markedOffline, 2);
    const serverStates = await pool.query<{ server_instance_id: string; status: string }>(
      "SELECT server_instance_id, status FROM server_instances WHERE server_instance_id = ANY($1::uuid[])",
      [[staleDrainingServerId, staleProvisioningServerId, freshReadyServerId, freshProvisioningServerId]],
    );
    const statuses = new Map(serverStates.rows.map(row => [row.server_instance_id, row.status]));
    assert.equal(statuses.get(staleDrainingServerId), "offline");
    assert.equal(statuses.get(staleProvisioningServerId), "offline");
    assert.equal(statuses.get(freshReadyServerId), "ready");
    assert.equal(statuses.get(freshProvisioningServerId), "provisioning");

    assert.equal((await pool.query("SELECT 1 FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2", [accountId, staleNonce])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2", [accountId, freshNonce])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM steam_auth_rate_limit_buckets WHERE client_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM steam_auth_rate_limit_buckets WHERE client_hash = $1", [freshHash])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM session_rate_limit_buckets WHERE scope_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_link_rate_limit_buckets WHERE scope_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM community_agent_rate_limit_buckets WHERE scope_hash = $1", [staleHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM community_agent_rate_limit_buckets WHERE scope_hash = $1", [freshHash])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM account_identity_link_challenges WHERE challenge_id = $1", [staleChallengeId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_identity_link_challenges WHERE challenge_id = $1", [freshChallengeId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM account_identity_unlink_challenges WHERE challenge_id = $1", [staleUnlinkChallengeId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_identity_unlink_challenges WHERE challenge_id = $1", [freshUnlinkChallengeId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM community_agent_pairing_challenges WHERE challenge_id = $1", [staleAgentPairingChallengeId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM community_agent_pairing_challenges WHERE challenge_id = $1", [freshAgentPairingChallengeId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM mobile_auth_challenges WHERE challenge_id = $1", [staleMobileChallengeId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM mobile_auth_challenges WHERE challenge_id = $1", [freshMobileChallengeId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM steam_openid_login_challenges WHERE challenge_id = $1", [staleSteamOpenIdChallengeId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM steam_openid_login_challenges WHERE challenge_id = $1", [freshSteamOpenIdChallengeId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM steam_openid_response_nonces WHERE response_nonce = $1", [staleSteamOpenIdNonce])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM steam_openid_response_nonces WHERE response_nonce = $1", [freshSteamOpenIdNonce])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM account_sessions WHERE id = $1", [staleSessionId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_session_tokens WHERE token_hash = $1", [staleSessionHash])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM account_sessions WHERE id = $1", [freshSessionId])).rowCount, 1);
  } finally {
    await pool.query("DELETE FROM service_request_nonces WHERE principal_id = $1", [accountId]).catch(() => undefined);
    await pool.query("DELETE FROM steam_auth_rate_limit_buckets WHERE client_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM session_rate_limit_buckets WHERE scope_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM account_link_rate_limit_buckets WHERE scope_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM community_agent_rate_limit_buckets WHERE scope_hash IN ($1, $2)", [staleHash, freshHash]).catch(() => undefined);
    await pool.query("DELETE FROM account_identity_link_challenges WHERE challenge_id IN ($1, $2)", [staleChallengeId, freshChallengeId]).catch(() => undefined);
    await pool.query("DELETE FROM account_identity_unlink_challenges WHERE challenge_id IN ($1, $2)", [staleUnlinkChallengeId, freshUnlinkChallengeId]).catch(() => undefined);
    await pool.query("DELETE FROM community_agent_pairing_challenges WHERE challenge_id IN ($1, $2)", [staleAgentPairingChallengeId, freshAgentPairingChallengeId]).catch(() => undefined);
    await pool.query("DELETE FROM mobile_auth_challenges WHERE challenge_id IN ($1, $2)", [staleMobileChallengeId, freshMobileChallengeId]).catch(() => undefined);
    await pool.query("DELETE FROM steam_openid_login_challenges WHERE challenge_id IN ($1, $2)", [staleSteamOpenIdChallengeId, freshSteamOpenIdChallengeId]).catch(() => undefined);
    await pool.query("DELETE FROM steam_openid_response_nonces WHERE response_nonce IN ($1, $2)", [staleSteamOpenIdNonce, freshSteamOpenIdNonce]).catch(() => undefined);
    await pool.query("DELETE FROM account_sessions WHERE id IN ($1, $2)", [staleSessionId, freshSessionId]).catch(() => undefined);
    await pool.query("DELETE FROM accounts WHERE account_id = $1", [accountId]).catch(() => undefined);
    await pool.end();
  }
});
