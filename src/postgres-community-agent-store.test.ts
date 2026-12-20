import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import type { CommunityAgentHeartbeat } from "./postgres-community-agent-store.js";

const identity = {
  communityServerId: "b5a64d52-65bc-4d37-a86e-ef55d2475e1a",
  credentialId: "9eec0c6d-34b4-45c5-8d68-4d7a9c2b2f1a",
};
const generation = "3b241101-e2bb-4255-8caf-4136c566a962";
const listing = {
  enabled: true as const,
  address: "game.example.org",
  gamePort: 27015,
  queryPort: 27016,
  maxPlayers: 16,
  region: "europe" as const,
  passwordProtected: false,
  tags: ["community"],
};

function storeThatMustNotConnect() {
  const pool = {
    async connect() { throw new Error("Database must not be reached for invalid heartbeat data."); },
  } as unknown as Pool;
  return new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
}

function heartbeat(overrides: Partial<CommunityAgentHeartbeat> = {}): CommunityAgentHeartbeat {
  return {
    protocolVersion: 1 as const,
    agentVersion: "0.1.0",
    processGeneration: generation,
    sequence: 1,
    processState: "running" as const,
    playerCount: 4,
    publicListing: listing,
    ...overrides,
  };
}

test("Community Agent store rejects player counts above the advertised server capacity", async () => {
  const store = storeThatMustNotConnect();
  await assert.rejects(
    () => store.heartbeat(identity, heartbeat({ playerCount: 17 })),
    { name: "TypeError", message: "Invalid community Agent heartbeat." },
  );
});

test("Community Agent store rejects invalid public listing ports and duplicate tags", async () => {
  const store = storeThatMustNotConnect();
  await assert.rejects(
    () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, gamePort: 65536 } })),
    TypeError,
  );
  await assert.rejects(
    () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, tags: ["pvp", "pvp"] } })),
    TypeError,
  );
});


test("Community Agent store enforces owner command parameter schemas before database access", async () => {
  const store = storeThatMustNotConnect();
  await assert.rejects(
    () => store.createOwnerCommand({
      accountId: "psz-account-owner-1",
      communityServerId: identity.communityServerId,
      idempotencyKey: "start-1",
      operation: "server.start",
      parameters: { shellCommand: "unsafe" },
    }),
    TypeError,
  );
  await assert.rejects(
    () => store.createOwnerCommand({
      accountId: "psz-account-owner-1",
      communityServerId: identity.communityServerId,
      idempotencyKey: "restart-1",
      operation: "server.restart",
      parameters: { gracefulTimeoutSeconds: 121 },
    }),
    TypeError,
  );
  await assert.rejects(
    () => store.createOwnerCommand({
      accountId: "psz-account-owner-1",
      communityServerId: identity.communityServerId,
      idempotencyKey: "update-1",
      operation: "server.update",
    }),
    TypeError,
  );
});


test("Community Agent store validates owner credential management identities before database access", async () => {
  const store = storeThatMustNotConnect();
  await assert.rejects(
    () => store.revokeOwnerAgentCredential({
      accountId: "invalid account",
      communityServerId: identity.communityServerId,
    }),
    TypeError,
  );
  await assert.rejects(
    () => store.rotateOwnerAgentCredential({
      accountId: "psz-account-owner-1",
      communityServerId: identity.communityServerId,
      credentialId: identity.credentialId,
      tokenDigest: "not-a-digest",
    }),
    TypeError,
  );
});


test("Community Agent store lists only the authenticated owner's servers without credential material", async () => {
  let sql = "";
  let params: unknown[] = [];
  const pool = {
    async query(query: string, values: unknown[] = []) {
      sql = query;
      params = values;
      return {
        rows: [{
          community_server_id: identity.communityServerId,
          display_name: "Owner VPS",
          created_at: new Date("2026-12-19T10:00:00.000Z"),
          revoked_at: null,
          agent_version: "0.1.0",
          server_process_state: "running",
          server_build: "0.1.0",
          current_map: "psz_city",
          current_mode: "containment",
          player_count: 4,
          last_seen_at: new Date("2026-12-19T12:00:00.000Z"),
          heartbeat_fresh: true,
          agent_credential_active: true,
          is_listed: false,
          public_address: null,
          game_port: null,
          query_port: null,
          max_players: null,
          region: "unknown",
          password_protected: false,
          tags: [],
        }],
        rowCount: 1,
      };
    },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const servers = await store.listOwnerServers("psz-account-owner-1");
  assert.match(sql, /WHERE owner_account_id = \$1/);
  assert.match(sql, /ORDER BY created_at DESC/);
  assert.match(sql, /LIMIT 100/);
  assert.doesNotMatch(sql, /token_digest|agentCredential/i);
  assert.deepEqual(params, ["psz-account-owner-1"]);
  assert.equal(servers.length, 1);
  assert.equal(servers[0]?.communityServerId, identity.communityServerId);
  assert.equal(servers[0]?.heartbeatFresh, true);
  assert.equal(servers[0]?.agentCredentialActive, true);
  assert.equal(servers[0]?.publicListing.enabled, false);
  assert.equal(servers[0]?.publicListing.address, null);
});


test("Community Agent heartbeat fails closed and hides a server when publicListing is omitted", async () => {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      statements.push({ sql, values });
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation, heartbeat_sequence: "0" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE community_servers SET last_seen_at")) {
        return { rows: [{ last_seen_at: new Date("2026-12-19T12:00:00.000Z") }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.heartbeat(identity, heartbeat({ publicListing: undefined }));
  assert.equal(result.status, "accepted");
  const update = statements.find(entry => entry.sql.includes("UPDATE community_servers SET last_seen_at"));
  assert.ok(update, "heartbeat must persist server state");
  assert.match(update.sql, /is_listed = COALESCE\(\$20, FALSE\)/);
  assert.equal(update.values[19], null);
  assert.ok(statements.some(entry => entry.sql === "COMMIT"));
});


test("Community Agent store returns command status only through the owning server account", async () => {
  let sql = "";
  let params: unknown[] = [];
  const pool = {
    async query(query: string, values: unknown[] = []) {
      sql = query;
      params = values;
      return {
        rows: [{
          command_id: "a2b8c9d0-1111-4111-8111-111111111111",
          operation: "server.restart",
          parameters: { gracefulTimeoutSeconds: 30 },
          status: "running",
          result_code: null,
          safe_message: null,
          created_at: new Date("2026-12-19T12:00:00.000Z"),
          expires_at: new Date("2026-12-19T12:02:00.000Z"),
          delivered_at: new Date("2026-12-19T12:00:01.000Z"),
          started_at: new Date("2026-12-19T12:00:02.000Z"),
          completed_at: null,
        }],
        rowCount: 1,
      };
    },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const command = await store.getOwnerCommand({
    accountId: "psz-account-owner-1",
    communityServerId: identity.communityServerId,
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
  });
  assert.match(sql, /server\.owner_account_id = \$3/);
  assert.match(sql, /command\.community_server_id = \$2/);
  assert.deepEqual(params, [
    "a2b8c9d0-1111-4111-8111-111111111111",
    identity.communityServerId,
    "psz-account-owner-1",
  ]);
  assert.equal(command?.status, "running");
  assert.equal(command?.completedAt, null);
});


test("Community Agent credential rotation revokes the prior token before inserting its replacement in one transaction", async () => {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      statements.push({ sql, values });
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: identity.communityServerId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const replacementId = "b6b34e9d-4e65-4f02-bdb5-2e4d2f8f0b1a";
  const digest = "a".repeat(64);
  await store.rotateOwnerAgentCredential({
    accountId: "psz-account-owner-1",
    communityServerId: identity.communityServerId,
    credentialId: replacementId,
    tokenDigest: digest,
  });
  const revokeIndex = statements.findIndex(entry => entry.sql.includes("UPDATE community_agent_credentials SET revoked_at"));
  const unlistIndex = statements.findIndex(entry => entry.sql.includes("UPDATE community_servers SET is_listed = FALSE"));
  const insertIndex = statements.findIndex(entry => entry.sql.includes("INSERT INTO community_agent_credentials"));
  const auditIndex = statements.findIndex(entry => entry.sql.includes("agent.credential.rotated"));
  const commitIndex = statements.findIndex(entry => entry.sql === "COMMIT");
  assert.ok(statements[0]?.sql === "BEGIN");
  assert.ok(revokeIndex > 0);
  assert.ok(unlistIndex > revokeIndex);
  assert.ok(insertIndex > unlistIndex);
  assert.ok(auditIndex > insertIndex);
  assert.ok(commitIndex > auditIndex);
  assert.deepEqual(statements[insertIndex]?.values, [replacementId, identity.communityServerId, digest]);
});


test("Community Agent credential revocation immediately unlists the server in the same transaction", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: identity.communityServerId }], rowCount: 1 };
      }
      if (sql.includes("UPDATE community_agent_credentials")) return { rows: [{ credential_id: identity.credentialId }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const revoked = await store.revokeOwnerAgentCredential({
    accountId: "psz-account-owner-1",
    communityServerId: identity.communityServerId,
  });
  const unlistIndex = statements.findIndex(sql => sql.includes("UPDATE community_servers SET is_listed = FALSE"));
  const commitIndex = statements.findIndex(sql => sql === "COMMIT");
  assert.equal(revoked, true);
  assert.ok(unlistIndex > 0);
  assert.ok(commitIndex > unlistIndex);
});


test("Community Agent polling expires queued and in-flight commands without redelivery ambiguity", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, community_server_id, idempotency_key")) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.pollCommand(identity, generation);
  assert.equal(result, null);
  const expiry = statements.find(sql => sql.includes("WITH expired AS"));
  assert.ok(expiry, "poll must atomically expire overdue commands and write audit events");
  assert.match(expiry, /status IN \('queued','delivered','accepted','running'\)/);
  assert.match(expiry, /execution_indeterminate/);
  assert.match(expiry, /command_expired/);
  assert.match(expiry, /command\.expired_indeterminate/);
  assert.match(expiry, /command\.expired_before_delivery/);
  const selection = statements.find(sql => sql.includes("FROM community_server_commands AS candidate"));
  assert.ok(selection, "poll must select queued commands through the lifecycle gate");
  assert.match(selection, /candidate\.operation NOT IN \('server\.start','server\.stop','server\.restart','server\.update'\) OR NOT EXISTS/);
  assert.match(selection, /active\.status IN \('delivered','accepted','running'\)/);
  assert.match(selection, /active\.operation IN \('server\.start','server\.stop','server\.restart','server\.update'\)/);
  assert.match(selection, /FOR UPDATE OF candidate SKIP LOCKED/);
  assert.ok(statements.includes("COMMIT"));
});


test("stale Agent generation cannot acknowledge a command", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: "55ac8d42-9a10-4a23-8f45-4f96bcf4e8d2" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.acknowledgeCommand({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    accepted: true,
  });
  assert.equal(result, "conflict");
  assert.equal(statements.some(sql => sql.includes("WITH expired AS")), false);
  assert.ok(statements.includes("ROLLBACK"));
});

test("stale Agent generation cannot report a command result", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: "55ac8d42-9a10-4a23-8f45-4f96bcf4e8d2" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.reportCommandResult({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    state: "succeeded",
  });
  assert.equal(result, "conflict");
  assert.equal(statements.some(sql => sql.includes("WITH expired AS")), false);
  assert.ok(statements.includes("ROLLBACK"));
});

test("expired Agent acknowledgements record an indeterminate outcome and audit event", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: [{ status: "expired", delivered_process_generation: generation }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.acknowledgeCommand({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    accepted: true,
  });
  assert.equal(result, "conflict");
  const expiry = statements.find(sql => sql.includes("WITH expired AS"));
  assert.ok(expiry);
  const serverLockIndex = statements.findIndex(sql => sql.includes("SELECT server.process_generation"));
  const expiryIndex = statements.findIndex(sql => sql.includes("WITH expired AS"));
  assert.ok(serverLockIndex > 0 && serverLockIndex < expiryIndex, "server row must be locked before command expiry updates");
  assert.match(statements[serverLockIndex]!, /FOR UPDATE OF server/);
  assert.match(expiry, /execution_indeterminate/);
  assert.match(expiry, /command\.expired_indeterminate/);
  assert.ok(statements.includes("ROLLBACK"));
});

test("expired Agent results record an indeterminate outcome and audit event", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: [{ status: "expired", delivered_process_generation: generation }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.reportCommandResult({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    state: "succeeded",
  });
  assert.equal(result, "conflict");
  const expiry = statements.find(sql => sql.includes("WITH expired AS"));
  assert.ok(expiry);
  const serverLockIndex = statements.findIndex(sql => sql.includes("SELECT server.process_generation"));
  const expiryIndex = statements.findIndex(sql => sql.includes("WITH expired AS"));
  assert.ok(serverLockIndex > 0 && serverLockIndex < expiryIndex, "server row must be locked before command expiry updates");
  assert.match(statements[serverLockIndex]!, /FOR UPDATE OF server/);
  assert.match(expiry, /execution_indeterminate/);
  assert.match(expiry, /command\.expired_indeterminate/);
  assert.ok(statements.includes("ROLLBACK"));
});

test("owner command idempotency is serialized by locking the owned server row", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      statements.push(sql);
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: identity.communityServerId }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, operation, parameters FROM community_server_commands")) {
        return {
          rows: [{
            command_id: "a2b8c9d0-1111-4111-8111-111111111111",
            operation: "server.restart",
            parameters: { gracefulTimeoutSeconds: 30 },
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });

  const same = await store.createOwnerCommand({
    accountId: "psz-account-owner-1",
    communityServerId: identity.communityServerId,
    idempotencyKey: "restart-stable-1",
    operation: "server.restart",
    parameters: { gracefulTimeoutSeconds: 30 },
  });
  assert.deepEqual(same, {
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
    status: "existing",
  });

  const serverLockIndex = statements.findIndex(sql => sql.includes("SELECT community_server_id FROM community_servers"));
  const priorLookupIndex = statements.findIndex(sql => sql.includes("SELECT command_id, operation, parameters FROM community_server_commands"));
  assert.ok(serverLockIndex >= 0 && priorLookupIndex > serverLockIndex);
  assert.match(statements[serverLockIndex], /owner_account_id = \$2 AND revoked_at IS NULL FOR UPDATE/);
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO community_server_commands")), false);
  assert.equal(statements.some(sql => sql.includes("command.queued")), false);
});

test("owner command idempotency rejects reuse of a key with different operation parameters", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: identity.communityServerId }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, operation, parameters FROM community_server_commands")) {
        return {
          rows: [{
            command_id: "a2b8c9d0-1111-4111-8111-111111111111",
            operation: "server.restart",
            parameters: { gracefulTimeoutSeconds: 30 },
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });

  const conflict = await store.createOwnerCommand({
    accountId: "psz-account-owner-1",
    communityServerId: identity.communityServerId,
    idempotencyKey: "restart-stable-1",
    operation: "server.restart",
    parameters: { gracefulTimeoutSeconds: 60 },
  });
  assert.deepEqual(conflict, {
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
    status: "conflict",
  });
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO community_server_commands")), false);
});


test("Community Agent ephemeral cleanup deletes bounded expired data transactionally and retains command history", async () => {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      statements.push({ sql, values });
      if (sql.includes("DELETE FROM community_agent_pairing_challenges")) {
        return { rows: [{ challenge_id: "b5a64d52-65bc-4d37-a86e-ef55d2475e1a" }], rowCount: 1 };
      }
      if (sql.includes("DELETE FROM community_agent_rate_limit_buckets")) {
        return { rows: [{ scope_hash: "a".repeat(64) }, { scope_hash: "b".repeat(64) }], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const result = await store.cleanupExpiredEphemeralData(250);

  assert.deepEqual(result, { pairingChallengesDeleted: 1, rateLimitBucketsDeleted: 2 });
  assert.equal(statements[0]?.sql, "BEGIN");
  const pairingDelete = statements.find(entry => entry.sql.includes("DELETE FROM community_agent_pairing_challenges"));
  const bucketDelete = statements.find(entry => entry.sql.includes("DELETE FROM community_agent_rate_limit_buckets"));
  assert.ok(pairingDelete);
  assert.ok(bucketDelete);
  assert.match(pairingDelete.sql, /expires_at < clock_timestamp\(\) - INTERVAL '24 hours'/);
  assert.match(pairingDelete.sql, /FOR UPDATE SKIP LOCKED LIMIT \$1/);
  assert.match(bucketDelete.sql, /window_started_at < clock_timestamp\(\) - INTERVAL '24 hours'/);
  assert.match(bucketDelete.sql, /FOR UPDATE SKIP LOCKED LIMIT \$1/);
  assert.deepEqual(pairingDelete.values, [250]);
  assert.deepEqual(bucketDelete.values, [250]);
  assert.equal(statements.some(entry => entry.sql.includes("DELETE FROM community_server_commands")), false);
  assert.equal(statements.some(entry => entry.sql.includes("DELETE FROM community_server_audit_events")), false);
  assert.equal(statements.at(-1)?.sql, "COMMIT");
});

test("Community Agent ephemeral cleanup validates batch size before opening a database connection", async () => {
  let connected = false;
  const pool = {
    async connect() {
      connected = true;
      throw new Error("Database must not be reached for invalid cleanup batch sizes.");
    },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  await assert.rejects(() => store.cleanupExpiredEphemeralData(10001), /batch size must be from 1 to 10000/i);
  assert.equal(connected, false);
});
