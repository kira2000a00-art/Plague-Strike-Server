import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

// Runs in CI against the disposable PostgreSQL 19 service when DATABASE_URL is present.
const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL fences revoked credentials and acknowledgements from a retired Agent process generation",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_agent_fencing_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 6,
      options: "-c search_path=" + schema,
    });

    try {
      const legacyServerId = randomUUID();
      const legacyGeneration = randomUUID();
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
        "058_community_owner_command_rate_limit.sql",
        "059_community_agent_ephemeral_cleanup.sql",
        "060_community_agent_auth_rate_limit.sql",
        "061_community_lifecycle_queue_safety.sql",
        "062_community_agent_generation_history_backfill.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
        if (migrationName === "055_community_agent_control_plane.sql") {
          // Simulate a server heartbeat persisted before generation history existed.
          await pool.query(
            "INSERT INTO community_servers " +
            "(community_server_id, owner_account_id, display_name, process_generation, heartbeat_sequence, last_seen_at) " +
            "VALUES ($1::uuid, 'legacy-agent-owner', 'Legacy generation backfill server', $2::uuid, 7, clock_timestamp())",
            [legacyServerId, legacyGeneration],
          );
        }
      }

      const backfilledGeneration = await pool.query<{
        last_sequence: string; retired_at: Date | null;
      }>(
        "SELECT last_sequence::text, retired_at FROM community_agent_process_generations " +
        "WHERE community_server_id = $1::uuid AND process_generation = $2::uuid",
        [legacyServerId, legacyGeneration],
      );
      assert.equal(backfilledGeneration.rowCount, 1);
      assert.equal(backfilledGeneration.rows[0]?.last_sequence, "7");
      assert.equal(backfilledGeneration.rows[0]?.retired_at, null);

      const store = new PostgresCommunityAgentStore(pool, {
        rateLimitPepper: "integration-test-rate-limit-pepper-32-bytes",
      });
      assert.equal(await store.consumeRateLimit({
        scopeType: "client",
        scopeValue: "integration-test-agent-client",
        action: "agent_auth",
        maxRequests: 1,
      }), true);
      assert.equal(await store.consumeRateLimit({
        scopeType: "client",
        scopeValue: "integration-test-agent-client",
        action: "agent_auth",
        maxRequests: 1,
      }), false);

      const accountId = "psz-agent-fencing-owner";
      const communityServerId = randomUUID();
      const oldGeneration = randomUUID();
      const newGeneration = randomUUID();
      const oldCredential = store.createAgentToken();

      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
        "VALUES ($1::uuid, $2, 'Credential fencing integration server', $3::uuid, 'running')",
        [communityServerId, accountId, oldGeneration],
      );
      // Model the prior authenticated heartbeat: the current generation must exist in history.
      await pool.query(
        "INSERT INTO community_agent_process_generations " +
        "(community_server_id, process_generation, last_sequence) VALUES ($1::uuid, $2::uuid, 1)",
        [communityServerId, oldGeneration],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [oldCredential.credentialId, communityServerId, oldCredential.digest],
      );

      const authenticatedOld = await store.authenticateAgent(oldCredential.token);
      assert.deepEqual(authenticatedOld, {
        communityServerId,
        credentialId: oldCredential.credentialId,
      });

      const replacement = store.createAgentToken();
      await store.rotateOwnerAgentCredential({
        accountId,
        communityServerId,
        credentialId: replacement.credentialId,
        tokenDigest: replacement.digest,
      });

      assert.equal(await store.authenticateAgent(oldCredential.token), null);
      const authenticatedNew = await store.authenticateAgent(replacement.token);
      assert.deepEqual(authenticatedNew, {
        communityServerId,
        credentialId: replacement.credentialId,
      });
      assert.ok(authenticatedNew);

      const heartbeat = await store.heartbeat(authenticatedNew, {
        protocolVersion: 1,
        agentVersion: "0.1.0",
        processGeneration: newGeneration,
        sequence: 1,
        processState: "running",
      });
      assert.equal(heartbeat.status, "accepted");

      const staleHeartbeat = await store.heartbeat(authenticatedNew, {
        protocolVersion: 1,
        agentVersion: "0.1.0",
        processGeneration: oldGeneration,
        sequence: 2,
        processState: "running",
      });
      assert.equal(staleHeartbeat.status, "stale_generation");

      const listing = await pool.query<{ is_listed: boolean }>(
        "SELECT is_listed FROM community_servers WHERE community_server_id = $1::uuid",
        [communityServerId],
      );
      assert.equal(listing.rows[0]?.is_listed, false);

      const command = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "fencing-start",
        operation: "server.start",
      });
      assert.equal(command.status, "queued");

      const delivered = await store.pollCommand(authenticatedNew, newGeneration);
      assert.ok(delivered !== null && delivered !== "stale_generation");
      assert.equal(delivered.commandId, command.commandId);

      const staleAck = await store.acknowledgeCommand({
        identity: authenticatedNew,
        processGeneration: oldGeneration,
        commandId: command.commandId,
        accepted: true,
      });
      assert.equal(staleAck, "conflict");

      const currentAck = await store.acknowledgeCommand({
        identity: authenticatedNew,
        processGeneration: newGeneration,
        commandId: command.commandId,
        accepted: true,
      });
      assert.equal(currentAck, "updated");

      const state = await pool.query<{ status: string }>(
        "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
        [command.commandId],
      );
      assert.equal(state.rows[0]?.status, "accepted");

      // A non-lifecycle status refresh can run while the lifecycle command is active.
      const refresh = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "fencing-status-refresh",
        operation: "server.status.refresh",
      });
      assert.equal(refresh.status, "queued");

      const refreshDelivery = await store.pollCommand(authenticatedNew, newGeneration);
      assert.ok(refreshDelivery !== null && refreshDelivery !== "stale_generation");
      assert.equal(refreshDelivery.commandId, refresh.commandId);

      const refreshAck = await store.acknowledgeCommand({
        identity: authenticatedNew,
        processGeneration: newGeneration,
        commandId: refresh.commandId,
        accepted: true,
      });
      assert.equal(refreshAck, "updated");

      const staleResult = await store.reportCommandResult({
        identity: authenticatedNew,
        processGeneration: oldGeneration,
        commandId: refresh.commandId,
        state: "running",
      });
      assert.equal(staleResult, "conflict");

      const currentResult = await store.reportCommandResult({
        identity: authenticatedNew,
        processGeneration: newGeneration,
        commandId: refresh.commandId,
        state: "running",
      });
      assert.equal(currentResult, "updated");

      // Two simultaneous polls for one server must not deliver the same queued command twice.
      const concurrentPollCommand = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "fencing-concurrent-poll",
        operation: "server.status.refresh",
      });
      assert.equal(concurrentPollCommand.status, "queued");

      const concurrentPolls = await Promise.all([
        store.pollCommand(authenticatedNew, newGeneration),
        store.pollCommand(authenticatedNew, newGeneration),
      ]);
      const deliveredResults = concurrentPolls.filter(
        (value): value is Exclude<NonNullable<typeof value>, "stale_generation"> => value !== null && value !== "stale_generation",
      );
      assert.equal(deliveredResults.length, 1);
      assert.equal(deliveredResults[0]?.commandId, concurrentPollCommand.commandId);
      assert.equal(concurrentPolls.filter(value => value === null).length, 1);

      const concurrentPollState = await pool.query<{ status: string }>(
        "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
        [concurrentPollCommand.commandId],
      );
      assert.equal(concurrentPollState.rows[0]?.status, "delivered");
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
