import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL poll rechecks an Agent credential after waiting behind credential rotation",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_agent_poll_rotation_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 3 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 8,
      options: "-c search_path=" + schema,
    });

    const waitFor = async (predicate: () => Promise<boolean>, description: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Timed out waiting for " + description);
    };

    let blocker: import("pg").PoolClient | null = null;
    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
        "058_community_owner_command_rate_limit.sql",
        "059_community_agent_ephemeral_cleanup.sql",
        "060_community_agent_auth_rate_limit.sql",
        "061_community_lifecycle_queue_safety.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      const store = new PostgresCommunityAgentStore(pool, {
        rateLimitPepper: "integration-test-rate-limit-pepper-32-bytes",
      });
      const accountId = "psz-poll-rotation-owner";
      const communityServerId = randomUUID();
      const generation = randomUUID();
      const oldCredential = store.createAgentToken();
      const replacement = store.createAgentToken();

      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
        "VALUES ($1::uuid, $2, 'Poll rotation race server', $3::uuid, 'running')",
        [communityServerId, accountId, generation],
      );
      await pool.query(
        "INSERT INTO community_agent_process_generations " +
        "(community_server_id, process_generation, last_sequence) VALUES ($1::uuid, $2::uuid, 1)",
        [communityServerId, generation],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [oldCredential.credentialId, communityServerId, oldCredential.digest],
      );
      const identity = {
        communityServerId,
        credentialId: oldCredential.credentialId,
      };
      const queued = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "poll-rotation-race",
        operation: "server.status.refresh",
      });
      assert.equal(queued.status, "queued");

      blocker = await pool.connect();
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT community_server_id FROM community_servers WHERE community_server_id = $1::uuid FOR UPDATE",
        [communityServerId],
      );

      const rotation = store.rotateOwnerAgentCredential({
        accountId,
        communityServerId,
        credentialId: replacement.credentialId,
        tokenDigest: replacement.digest,
      });

      await waitFor(async () => {
        const result = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT community_server_id FROM community_servers%') AS waiting",
        );
        return result.rows[0]?.waiting === true;
      }, "credential rotation to wait for the server lock");

      const polling = store.pollCommand(identity, generation);
      await waitFor(async () => {
        const result = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT process_generation FROM community_servers%') AS waiting",
        );
        return result.rows[0]?.waiting === true;
      }, "poll to wait for the server lock");

      await blocker.query("COMMIT");
      blocker.release();
      blocker = null;

      await rotation;
      const pollResult = await polling;
      assert.equal(pollResult, null, "the revoked credential must not receive a queued command");

      const persisted = await pool.query<{ status: string; revoked_at: Date | null }>(
        "SELECT command.status, credential.revoked_at " +
        "FROM community_server_commands AS command " +
        "CROSS JOIN community_agent_credentials AS credential " +
        "WHERE command.command_id = $1::uuid AND credential.credential_id = $2::uuid",
        [queued.commandId, oldCredential.credentialId],
      );
      assert.equal(persisted.rows[0]?.status, "queued");
      assert.ok(persisted.rows[0]?.revoked_at);
    } finally {
      if (blocker) {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
      }
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);


test(
  "PostgreSQL ACK waits for poll delivery and accepts the delivered command exactly once",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_agent_poll_ack_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 3 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 8,
      options: "-c search_path=" + schema,
    });

    const waitFor = async (predicate: () => Promise<boolean>, description: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Timed out waiting for " + description);
    };

    let blocker: import("pg").PoolClient | null = null;
    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
        "058_community_owner_command_rate_limit.sql",
        "059_community_agent_ephemeral_cleanup.sql",
        "060_community_agent_auth_rate_limit.sql",
        "061_community_lifecycle_queue_safety.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      const store = new PostgresCommunityAgentStore(pool, {
        rateLimitPepper: "integration-test-rate-limit-pepper-32-bytes",
      });
      const accountId = "psz-poll-ack-owner";
      const communityServerId = randomUUID();
      const generation = randomUUID();
      const credential = store.createAgentToken();

      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
        "VALUES ($1::uuid, $2, 'Poll ACK race server', $3::uuid, 'running')",
        [communityServerId, accountId, generation],
      );
      await pool.query(
        "INSERT INTO community_agent_process_generations " +
        "(community_server_id, process_generation, last_sequence) VALUES ($1::uuid, $2::uuid, 1)",
        [communityServerId, generation],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [credential.credentialId, communityServerId, credential.digest],
      );
      const identity = { communityServerId, credentialId: credential.credentialId };
      const queued = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "poll-ack-race",
        operation: "server.status.refresh",
      });
      assert.equal(queued.status, "queued");

      blocker = await pool.connect();
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT community_server_id FROM community_servers WHERE community_server_id = $1::uuid FOR UPDATE",
        [communityServerId],
      );

      const polling = store.pollCommand(identity, generation);
      await waitFor(async () => {
        const result = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT process_generation FROM community_servers%') AS waiting",
        );
        return result.rows[0]?.waiting === true;
      }, "poll to wait for the server lock");

      const acknowledging = store.acknowledgeCommand({
        identity,
        processGeneration: generation,
        commandId: queued.commandId,
        accepted: true,
      });
      await waitFor(async () => {
        const result = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT server.process_generation FROM community_servers AS server%') AS waiting",
        );
        return result.rows[0]?.waiting === true;
      }, "ACK to queue behind poll on the server lock");

      await blocker.query("COMMIT");
      blocker.release();
      blocker = null;

      const [pollResult, ackResult] = await Promise.all([polling, acknowledging]);
      assert.notEqual(pollResult, null);
      assert.notEqual(pollResult, "stale_generation");
      if (pollResult === null || pollResult === "stale_generation") {
        throw new Error("Poll did not deliver the queued command.");
      }
      assert.equal(pollResult.commandId, queued.commandId);
      assert.equal(ackResult, "updated");

      const persisted = await pool.query<{ status: string; result_code: string | null }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [queued.commandId],
      );
      assert.equal(persisted.rows[0]?.status, "accepted");
      assert.equal(persisted.rows[0]?.result_code, null);

      const duplicateAck = await store.acknowledgeCommand({
        identity,
        processGeneration: generation,
        commandId: queued.commandId,
        accepted: true,
      });
      assert.equal(duplicateAck, "duplicate");
    } finally {
      if (blocker) {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
      }
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);


test(
  "PostgreSQL serializes concurrent ACK and running result transitions",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_agent_ack_result_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 3 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 8,
      options: "-c search_path=" + schema,
    });

    const waitFor = async (predicate: () => Promise<boolean>, description: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Timed out waiting for " + description);
    };

    let blocker: import("pg").PoolClient | null = null;
    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
        "058_community_owner_command_rate_limit.sql",
        "059_community_agent_ephemeral_cleanup.sql",
        "060_community_agent_auth_rate_limit.sql",
        "061_community_lifecycle_queue_safety.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      const store = new PostgresCommunityAgentStore(pool, {
        rateLimitPepper: "integration-test-rate-limit-pepper-32-bytes",
      });
      const accountId = "psz-agent-ack-result-owner";
      const communityServerId = randomUUID();
      const generation = randomUUID();
      const credential = store.createAgentToken();

      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
        "VALUES ($1::uuid, $2, 'ACK result race server', $3::uuid, 'running')",
        [communityServerId, accountId, generation],
      );
      await pool.query(
        "INSERT INTO community_agent_process_generations " +
        "(community_server_id, process_generation, last_sequence) VALUES ($1::uuid, $2::uuid, 1)",
        [communityServerId, generation],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [credential.credentialId, communityServerId, credential.digest],
      );

      const identity = { communityServerId, credentialId: credential.credentialId };
      const queued = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "ack-result-race",
        operation: "server.status.refresh",
      });
      assert.equal(queued.status, "queued");
      const delivered = await store.pollCommand(identity, generation);
      assert.notEqual(delivered, null);
      assert.notEqual(delivered, "stale_generation");
      if (delivered === null || delivered === "stale_generation") {
        throw new Error("Poll did not deliver the queued command.");
      }
      assert.equal(delivered.commandId, queued.commandId);

      blocker = await pool.connect();
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT community_server_id FROM community_servers WHERE community_server_id = $1::uuid FOR UPDATE",
        [communityServerId],
      );

      const acknowledging = store.acknowledgeCommand({
        identity,
        processGeneration: generation,
        commandId: queued.commandId,
        accepted: true,
      });
      await waitFor(async () => {
        const result = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT server.process_generation FROM community_servers AS server%') AS waiting",
        );
        return result.rows[0]?.waiting === true;
      }, "ACK to wait for the server lock");

      const reporting = store.reportCommandResult({
        identity,
        processGeneration: generation,
        commandId: queued.commandId,
        state: "running",
      });
      await waitFor(async () => {
        const result = await admin.query<{ waiting_count: string }>(
          "SELECT count(*)::text AS waiting_count FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT server.process_generation FROM community_servers AS server%'",
        );
        return Number(result.rows[0]?.waiting_count) >= 2;
      }, "running result to queue behind ACK on the server lock");

      await blocker.query("COMMIT");
      blocker.release();
      blocker = null;

      const [ackResult, runningResult] = await Promise.all([acknowledging, reporting]);
      assert.equal(ackResult, "updated");
      assert.equal(runningResult, "updated");

      const persisted = await pool.query<{ status: string; result_code: string | null }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [queued.commandId],
      );
      assert.deepEqual(persisted.rows[0], { status: "running", result_code: null });

      const duplicateRunningResult = await store.reportCommandResult({
        identity,
        processGeneration: generation,
        commandId: queued.commandId,
        state: "running",
      });
      assert.equal(duplicateRunningResult, "duplicate");
    } finally {
      if (blocker) {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
      }
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
