import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL Community Agent command delivery lease reclaims lost deliveries and fences old generations",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_community_agent_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 6,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
      ]) {
        const sql = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
        await pool.query(sql);
      }

      const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "x".repeat(32) });
      const serverId = randomUUID();
      const credentialId = randomUUID();
      const generationA = randomUUID();
      const generationB = randomUUID();

      await pool.query(
        "INSERT INTO community_servers (community_server_id, owner_account_id, display_name, process_generation) " +
        "VALUES ($1::uuid, 'agent-test-owner', 'Agent integration test', $2::uuid)",
        [serverId, generationA],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, $3)",
        [credentialId, serverId, Buffer.alloc(32, 7)],
      );

      const lostDeliveryId = randomUUID();
      await pool.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
        "created_at, expires_at, delivered_at, delivered_process_generation) " +
        "VALUES ($1::uuid, $2::uuid, 'agent-test-owner', 'lost-delivery', 'server.status.refresh', 'delivered', " +
        "clock_timestamp() - interval '2 minutes', clock_timestamp() + interval '5 minutes', " +
        "clock_timestamp() - interval '61 seconds', $3::uuid)",
        [lostDeliveryId, serverId, generationA],
      );

      const redelivered = await store.pollCommand(
        { communityServerId: serverId, credentialId },
        generationA,
      );
      assert.equal(redelivered && redelivered !== "stale_generation" ? redelivered.commandId : null, lostDeliveryId);

      const afterLease = await pool.query(
        "SELECT status, delivered_process_generation, delivered_at " +
        "FROM community_server_commands WHERE command_id = $1::uuid",
        [lostDeliveryId],
      );
      assert.equal(afterLease.rows[0]?.status, "delivered");
      assert.equal(afterLease.rows[0]?.delivered_process_generation, generationA);
      assert.ok(afterLease.rows[0]?.delivered_at instanceof Date);
      assert.ok(afterLease.rows[0].delivered_at.getTime() > Date.now() - 10_000,
        "redelivery must refresh delivered_at rather than preserve the expired lease");
      await pool.query(
        "UPDATE community_server_commands SET status = 'accepted', acknowledged_at = clock_timestamp() " +
        "WHERE command_id = $1::uuid",
        [lostDeliveryId],
      );

      const generationBoundId = randomUUID();
      await pool.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
        "created_at, expires_at, delivered_at, delivered_process_generation) " +
        "VALUES ($1::uuid, $2::uuid, 'agent-test-owner', 'generation-takeover', " +
        "'server.status.refresh', 'delivered', clock_timestamp() - interval '1 minute', " +
        "clock_timestamp() + interval '5 minutes', clock_timestamp(), $3::uuid)",
        [generationBoundId, serverId, generationA],
      );
      await pool.query(
        "UPDATE community_servers SET process_generation = $2::uuid WHERE community_server_id = $1::uuid",
        [serverId, generationB],
      );

      const takenOver = await store.pollCommand(
        { communityServerId: serverId, credentialId },
        generationB,
      );
      assert.equal(takenOver && takenOver !== "stale_generation" ? takenOver.commandId : null, generationBoundId);
      const afterTakeover = await pool.query(
        "SELECT status, delivered_process_generation FROM community_server_commands WHERE command_id = $1::uuid",
        [generationBoundId],
      );
      assert.equal(afterTakeover.rows[0]?.status, "delivered");
      assert.equal(afterTakeover.rows[0]?.delivered_process_generation, generationB);

      const staleGenerationPoll = await store.pollCommand(
        { communityServerId: serverId, credentialId },
        generationA,
      );
      assert.equal(staleGenerationPoll, "stale_generation",
        "a retired process generation must not reclaim or receive commands");

      const expiredIds: string[] = [];
      for (const status of ["queued", "delivered", "accepted", "running"] as const) {
        const commandId = randomUUID();
        expiredIds.push(commandId);
        await pool.query(
          "INSERT INTO community_server_commands " +
          "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
          "created_at, expires_at, delivered_at, delivered_process_generation) " +
          "VALUES ($1::uuid, $2::uuid, 'agent-test-owner', $3, 'server.status.refresh', $4, " +
          "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 minute', " +
          "CASE WHEN $4 = 'queued' THEN NULL ELSE clock_timestamp() - interval '90 seconds' END, " +
          "CASE WHEN $4 = 'queued' THEN NULL ELSE $5::uuid END)",
          [commandId, serverId, "expired-" + status, status, generationB],
        );
      }

      const noCommand = await store.pollCommand(
        { communityServerId: serverId, credentialId },
        generationB,
      );
      assert.equal(noCommand, null);
      const expired = await pool.query(
        "SELECT status FROM community_server_commands WHERE command_id = ANY($1::uuid[])",
        [expiredIds],
      );
      assert.equal(expired.rowCount, expiredIds.length);
      assert.ok(expired.rows.every(row => row.status === "expired"),
        "expired queued and active command states must all become terminal");

      const concurrentIds = [randomUUID(), randomUUID()];
      for (let index = 0; index < concurrentIds.length; index += 1) {
        await pool.query(
          "INSERT INTO community_server_commands " +
          "(command_id, community_server_id, actor_account_id, idempotency_key, operation, expires_at) " +
          "VALUES ($1::uuid, $2::uuid, 'agent-test-owner', $3, 'server.status.refresh', " +
          "clock_timestamp() + interval '5 minutes')",
          [concurrentIds[index], serverId, "parallel-" + index],
        );
      }
      const concurrentPolls = await Promise.all([
        store.pollCommand({ communityServerId: serverId, credentialId }, generationB),
        store.pollCommand({ communityServerId: serverId, credentialId }, generationB),
      ]);
      const concurrentDelivered = concurrentPolls.flatMap(command =>
        command && command !== "stale_generation" ? [command.commandId] : []);
      assert.equal(new Set(concurrentDelivered).size, concurrentDelivered.length,
        "concurrent poll transactions must not deliver the same command twice");
      assert.equal(concurrentDelivered.length, 2,
        "serialized concurrent polls should each claim a distinct queued command");
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });


test("PostgreSQL Community Agent credential revocation is owner-scoped, atomic and idempotent",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_community_agent_revoke_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_agent_owner_command_rate_limit.sql",
        "058_community_agent_credential_revocation.sql",
      ]) {
        const sql = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
        await pool.query(sql);
      }

      const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "x".repeat(32) });
      const serverId = randomUUID();
      const credential = store.createAgentToken();
      await pool.query(
        "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) " +
        "VALUES ($1::uuid, 'credential-owner', 'Credential revocation integration test')",
        [serverId],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [credential.credentialId, serverId, credential.digest],
      );

      assert.deepEqual(await store.authenticateAgent(credential.token), {
        communityServerId: serverId,
        credentialId: credential.credentialId,
      });
      assert.equal(await store.revokeAgentCredential({
        accountId: "wrong-owner",
        communityServerId: serverId,
      }), "not_found");
      assert.deepEqual(await store.authenticateAgent(credential.token), {
        communityServerId: serverId,
        credentialId: credential.credentialId,
      });

      assert.equal(await store.revokeAgentCredential({
        accountId: "credential-owner",
        communityServerId: serverId,
      }), "revoked");
      assert.equal(await store.authenticateAgent(credential.token), null);
      assert.equal(await store.revokeAgentCredential({
        accountId: "credential-owner",
        communityServerId: serverId,
      }), "already_revoked");

      const audit = await pool.query(
        "SELECT event_type, actor_account_id, outcome_code FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid",
        [serverId],
      );
      assert.equal(audit.rowCount, 1);
      assert.deepEqual(audit.rows[0], {
        event_type: "agent.credential_revoked",
        actor_account_id: "credential-owner",
        outcome_code: "owner_request",
      });
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
