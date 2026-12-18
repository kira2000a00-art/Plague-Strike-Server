import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL Community Server owner queries and commands enforce account isolation", { skip: !databaseUrl }, async () => {
  const schema = "psz_community_owner_test_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 6,
    options: "-c search_path=" + schema,
  });

  try {
    for (const name of [
      "055_community_agent_control_plane.sql",
      "056_community_agent_fencing_and_rate_limits.sql",
      "067_community_agent_owner_command_rate_limit.sql",
    ]) {
      const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
      await pool.query(sql);
    }
    const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(64) });
    const ownerA = "owner-a";
    const ownerB = "owner-b";
    const serverA = randomUUID();
    const serverB = randomUUID();
    const revokedServer = randomUUID();

    await pool.query(
      "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) VALUES " +
      "($1::uuid, $2, 'Owner A VPS'), ($3::uuid, $4, 'Owner B VPS'), ($5::uuid, $2, 'Revoked VPS')",
      [serverA, ownerA, serverB, ownerB, revokedServer],
    );
    await pool.query(
      "UPDATE community_servers SET revoked_at = clock_timestamp() WHERE community_server_id = $1::uuid",
      [revokedServer],
    );

    const listA = await store.listOwnedServers(ownerA);
    assert.deepEqual(listA.map(server => server.communityServerId), [serverA]);
    assert.equal(await store.getOwnedServer(ownerA, serverB), null);
    assert.equal(await store.getOwnedServer(ownerA, revokedServer) !== null, true);
    assert.equal((await store.getOwnedServer(ownerA, serverA))?.displayName, "Owner A VPS");

    const ownCommand = await store.createOwnerCommand({
      accountId: ownerA,
      communityServerId: serverA,
      idempotencyKey: "owner-a-command-1",
      operation: "server.start",
    });
    assert.equal(ownCommand.status, "queued");

    await assert.rejects(
      store.createOwnerCommand({
        accountId: ownerA,
        communityServerId: serverB,
        idempotencyKey: "cross-account-command",
        operation: "server.start",
      }),
      /COMMUNITY_SERVER_NOT_FOUND/,
    );
    await assert.rejects(
      store.createOwnerCommand({
        accountId: ownerB,
        communityServerId: serverA,
        idempotencyKey: "cross-account-command-2",
        operation: "server.start",
      }),
      /COMMUNITY_SERVER_NOT_FOUND/,
    );

    assert.equal(await store.consumeRateLimit({
      scopeType: "account", scopeValue: ownerA, action: "owner_command", maxRequests: 30,
    }), true);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
