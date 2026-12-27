import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import { CommunityAgentHttpClient } from "./community-agent-http-client.js";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL-backed Community Agent enrollment, heartbeat, poll, ACK and result work end to end",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_community_agent_http_test_" + randomUUID().replaceAll("-", "");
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
        "057_community_agent_owner_command_rate_limit.sql",
        "058_community_agent_credential_revocation.sql",
        "059_community_agent_credential_rotation.sql",
      ]) {
        const sql = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
        await pool.query(sql);
      }

      const ownerAccountId = "agent-http-integration-owner";
      const processGeneration = randomUUID();
      const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "x".repeat(32) });
      const handler = createCommunityAgentHttpHandler({
        store,
        async authenticate() {
          return {
            accountId: ownerAccountId,
            sessionBindingSecret: "s".repeat(48),
            transport: "bearer",
          };
        },
        async verifyCsrf() { return false; },
        allowedOrigins: ["https://owner.example.test"],
        getTrustedClientKey() { return "agent-http-integration-client"; },
      });

      async function ownerPost(path: string, body: Record<string, unknown>): Promise<Response> {
        return handler(new Request("https://api.example.test" + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }));
      }

      const challengeResponse = await ownerPost("/v1/community-agent/pairing-challenges", {
        serverLabel: "PostgreSQL HTTP integration fixture",
      });
      assert.equal(challengeResponse.status, 201);
      const challenge = await challengeResponse.json() as { pairingCode: string };
      assert.match(challenge.pairingCode, /^pszp_[A-Za-z0-9_-]{43}$/);

      const fetcher: typeof fetch = async (input, init) => handler(new Request(input, init));
      const enrollmentResponse = await fetcher("https://api.example.test/v1/community-agent/enroll", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ protocolVersion: "1", pairingCode: challenge.pairingCode }),
        redirect: "error",
        cache: "no-store",
      });
      assert.equal(enrollmentResponse.status, 201);
      assert.equal(enrollmentResponse.headers.get("cache-control"), "no-store");
      const enrollment = await enrollmentResponse.json() as {
        communityServerId: string;
        credentialId: string;
        agentCredential: string;
        protocolVersion: number;
      };
      assert.equal(enrollment.protocolVersion, 1);
      assert.match(enrollment.agentCredential, /^psza_[A-Za-z0-9_-]{43}$/);

      const client = new CommunityAgentHttpClient({
        apiOrigin: "https://api.example.test",
        agentCredential: enrollment.agentCredential,
        processGeneration,
        fetcher,
      });

      const heartbeat = await client.heartbeat({
        agentVersion: "0.1.0",
        serverProcessState: "running",
        serverBuild: "integration-build",
        currentMap: "psz_test_map",
        currentMode: "containment",
        playerCount: 0,
        telemetry: { cpuPercent: 4.5, memoryBytes: 1024 * 1024, diskFreeBytes: 10 * 1024 * 1024 },
      });
      assert.equal(heartbeat.nextHeartbeatSeconds, 15);

      const commandResponse = await ownerPost(
        "/v1/community-agent/servers/" + enrollment.communityServerId + "/commands",
        { idempotencyKey: "postgres-http-integration-1", operation: "server.status.refresh" },
      );
      assert.equal(commandResponse.status, 202);
      const queued = await commandResponse.json() as { commandId: string; status: string };
      assert.equal(queued.status, "queued");

      const command = await client.poll(0);
      assert.equal(command?.commandId, queued.commandId);
      assert.equal(command?.communityServerId, enrollment.communityServerId);
      assert.equal(command?.operation, "server.status.refresh");

      assert.equal(await client.acknowledge(queued.commandId, "accepted"), "accepted");
      assert.equal(await client.acknowledge(queued.commandId, "accepted"), "duplicate");
      assert.equal(await client.reportResult({ commandId: queued.commandId, state: "running" }), "accepted");
      assert.equal(await client.reportResult({
        commandId: queued.commandId,
        state: "succeeded",
        resultCode: "operation_completed",
        safeMessage: "PostgreSQL-backed HTTP integration completed.",
      }), "accepted");
      assert.equal(await client.reportResult({
        commandId: queued.commandId,
        state: "succeeded",
        resultCode: "operation_completed",
        safeMessage: "PostgreSQL-backed HTTP integration completed.",
      }), "duplicate");

      const server = await pool.query(
        "SELECT process_generation, heartbeat_sequence::text, server_process_state, agent_version, " +
        "server_build, current_map, current_mode, player_count FROM community_servers " +
        "WHERE community_server_id = $1::uuid",
        [enrollment.communityServerId],
      );
      assert.equal(server.rowCount, 1);
      assert.equal(server.rows[0]?.process_generation, processGeneration);
      assert.equal(server.rows[0]?.heartbeat_sequence, "1");
      assert.equal(server.rows[0]?.server_process_state, "running");
      assert.equal(server.rows[0]?.agent_version, "0.1.0");
      assert.equal(server.rows[0]?.server_build, "integration-build");
      assert.equal(server.rows[0]?.current_map, "psz_test_map");
      assert.equal(server.rows[0]?.current_mode, "containment");
      assert.equal(server.rows[0]?.player_count, 0);

      const commandState = await pool.query(
        "SELECT status, delivered_process_generation FROM community_server_commands WHERE command_id = $1::uuid",
        [queued.commandId],
      );
      assert.equal(commandState.rows[0]?.status, "succeeded");
      assert.equal(commandState.rows[0]?.delivered_process_generation, processGeneration);

      const credential = await store.authenticateAgent(enrollment.agentCredential);
      assert.deepEqual(credential, {
        communityServerId: enrollment.communityServerId,
        credentialId: enrollment.credentialId,
      });

      const rotationChallengeResponse = await ownerPost("/v1/community-agent/pairing-challenges", {
        serverLabel: "PostgreSQL HTTP integration fixture",
        communityServerId: enrollment.communityServerId,
      });
      assert.equal(rotationChallengeResponse.status, 201);
      const rotationChallenge = await rotationChallengeResponse.json() as {
        pairingCode: string;
        purpose: string;
      };
      assert.equal(rotationChallenge.purpose, "credential_rotation");
      const rotationResponse = await fetcher("https://api.example.test/v1/community-agent/enroll", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ protocolVersion: "1", pairingCode: rotationChallenge.pairingCode }),
        redirect: "error",
        cache: "no-store",
      });
      assert.equal(rotationResponse.status, 201);
      assert.equal(rotationResponse.headers.get("cache-control"), "no-store");
      const rotated = await rotationResponse.json() as {
        communityServerId: string;
        credentialId: string;
        agentCredential: string;
        protocolVersion: number;
      };
      assert.equal(rotated.communityServerId, enrollment.communityServerId);
      assert.notEqual(rotated.credentialId, enrollment.credentialId);
      assert.equal(rotated.protocolVersion, 1);
      assert.match(rotated.agentCredential, /^psza_[A-Za-z0-9_-]{43}$/);
      assert.equal(await store.authenticateAgent(enrollment.agentCredential), null);
      assert.deepEqual(await store.authenticateAgent(rotated.agentCredential), {
        communityServerId: enrollment.communityServerId,
        credentialId: rotated.credentialId,
      });

      const rotatedClient = new CommunityAgentHttpClient({
        apiOrigin: "https://api.example.test",
        agentCredential: rotated.agentCredential,
        // Credential rotation restarts the systemd unit; the new process must
        // use a fresh generation so its heartbeat sequence starts at zero.
        processGeneration: randomUUID(),
        fetcher,
      });
      const rotatedHeartbeat = await rotatedClient.heartbeat({
        agentVersion: "0.1.1",
        serverProcessState: "running",
        serverBuild: "integration-build",
        currentMap: "psz_test_map",
        currentMode: "containment",
        playerCount: 0,
        telemetry: { cpuPercent: 4.5, memoryBytes: 1024 * 1024, diskFreeBytes: 10 * 1024 * 1024 },
      });
      assert.equal(rotatedHeartbeat.nextHeartbeatSeconds, 15);

      const rotatedServer = await pool.query(
        "SELECT process_generation, heartbeat_sequence::text, agent_version FROM community_servers " +
        "WHERE community_server_id = $1::uuid",
        [enrollment.communityServerId],
      );
      assert.equal(rotatedServer.rowCount, 1);
      assert.notEqual(rotatedServer.rows[0]?.process_generation, processGeneration);
      assert.equal(rotatedServer.rows[0]?.heartbeat_sequence, "1");
      assert.equal(rotatedServer.rows[0]?.agent_version, "0.1.1");

      const credentialCounts = await pool.query(
        "SELECT count(*) FILTER (WHERE revoked_at IS NULL)::integer AS active_count, " +
        "count(*)::integer AS total_count FROM community_agent_credentials WHERE community_server_id = $1::uuid",
        [enrollment.communityServerId],
      );
      assert.deepEqual(credentialCounts.rows[0], { active_count: 1, total_count: 2 });

      const rotationAudit = await pool.query(
        "SELECT event_type, actor_account_id, outcome_code FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid ORDER BY occurred_at",
        [enrollment.communityServerId],
      );
      assert.equal(rotationAudit.rows.some(row =>
        row.event_type === "agent.credential_rotated" &&
        row.actor_account_id === ownerAccountId &&
        row.outcome_code === "owner_pairing"), true);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
