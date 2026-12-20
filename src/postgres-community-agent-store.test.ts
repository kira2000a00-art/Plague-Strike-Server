import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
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

test("Community Agent store rejects malformed heartbeat identity, sequence, version, and process state before database access", async () => {
  const store = storeThatMustNotConnect();
  const invalidHeartbeats = [
    heartbeat({ agentVersion: "invalid version!" }),
    heartbeat({ processGeneration: "not-a-uuid" }),
    heartbeat({ sequence: 1.5 }),
    heartbeat({ processState: "online" as CommunityAgentHeartbeat["processState"] }),
  ];

  for (const value of invalidHeartbeats) {
    await assert.rejects(
      () => store.heartbeat(identity, value),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store rejects out-of-range and unsafe telemetry values before database access", async () => {
  const store = storeThatMustNotConnect();
  const invalidTelemetry: Array<Partial<CommunityAgentHeartbeat>> = [
    { cpuPercent: -0.01 },
    { cpuPercent: 100.01 },
    { cpuPercent: Number.NaN },
    { cpuPercent: Number.POSITIVE_INFINITY },
    { memoryBytes: -1 },
    { memoryBytes: Number.MAX_SAFE_INTEGER + 1 },
    { diskFreeBytes: -1 },
    { diskFreeBytes: Number.MAX_SAFE_INTEGER + 1 },
  ];

  for (const telemetry of invalidTelemetry) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat(telemetry)),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store accepts telemetry boundary values", async () => {
  const store = storeThatMustNotConnect();
  const validTelemetry: Array<Partial<CommunityAgentHeartbeat>> = [
    { cpuPercent: 0 },
    { cpuPercent: 100 },
    { memoryBytes: 0 },
    { memoryBytes: Number.MAX_SAFE_INTEGER },
    { diskFreeBytes: 0 },
    { diskFreeBytes: Number.MAX_SAFE_INTEGER },
  ];

  for (const telemetry of validTelemetry) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat(telemetry)),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }
});

test("Community Agent store rejects negative and fractional player counts before database access", async () => {
  const store = storeThatMustNotConnect();
  for (const playerCount of [-1, 1.5]) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ playerCount })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store accepts player counts at zero and advertised capacity", async () => {
  const store = storeThatMustNotConnect();
  for (const playerCount of [0, listing.maxPlayers]) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ playerCount })),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }
});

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

test("Community Agent store accepts public listing port and capacity boundaries", async () => {
  const store = storeThatMustNotConnect();
  const validListings = [
    { ...listing, gamePort: 1, queryPort: 1, maxPlayers: 1 },
    { ...listing, gamePort: 65535, queryPort: 65535, maxPlayers: 512 },
    { ...listing, queryPort: null },
  ];
  for (const publicListing of validListings) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing, playerCount: 0 })),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }
});

test("Community Agent store rejects public listing ports outside the valid range", async () => {
  const store = storeThatMustNotConnect();
  const invalidListings = [
    { ...listing, gamePort: 0 },
    { ...listing, gamePort: 65536 },
    { ...listing, queryPort: 0 },
    { ...listing, queryPort: 65536 },
    { ...listing, maxPlayers: 0 },
    { ...listing, maxPlayers: 513 },
  ];
  for (const publicListing of invalidListings) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store rejects malformed public listing field types before database access", async () => {
  const store = storeThatMustNotConnect();
  const invalidListings = [
    { ...listing, address: 123 },
    { ...listing, enabled: "true" },
    { ...listing, enabled: null },
    { ...listing, passwordProtected: 0 },
    { ...listing, passwordProtected: null },
    { ...listing, region: null },
  ];
  for (const publicListing of invalidListings) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({
        publicListing: publicListing as unknown as NonNullable<CommunityAgentHeartbeat["publicListing"]>,
      })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store validates public listing DNS and IP address boundaries", async () => {
  const store = storeThatMustNotConnect();
  const maxLengthHostname = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
  const validAddresses = [
    "a",
    "127.0.0.1",
    "Game-01.EU.example.org",
    "::1",
    "2001:db8::1",
    "::ffff:192.0.2.1",
    "fe80::1%eth0",
    maxLengthHostname,
  ];
  for (const address of validAddresses) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, address } })),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }

  const invalidAddresses = [
    "",
    ".example.org",
    "example.org.",
    "game..example.org",
    "-game.example.org",
    "game-.example.org",
    "game_server.example.org",
    "game server.example.org",
    "[::1]",
    "2001:db8::gg",
    "a".repeat(64) + ".example",
    maxLengthHostname + ".a",
  ];
  for (const address of invalidAddresses) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, address } })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store accepts every supported public listing region and rejects unknown values", async () => {
  const store = storeThatMustNotConnect();
  const validRegions = [
    "europe",
    "north_america",
    "south_america",
    "asia",
    "oceania",
    "middle_east",
    "africa",
    "unknown",
  ];
  for (const region of validRegions) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({
        publicListing: {
          ...listing,
          region: region as NonNullable<CommunityAgentHeartbeat["publicListing"]>["region"],
        },
      })),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }

  const invalidRegions = ["", "Europe", "EUROPE", "europe-west", "antarctica", "unknown-region"];
  for (const region of invalidRegions) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({
        publicListing: {
          ...listing,
          region: region as NonNullable<CommunityAgentHeartbeat["publicListing"]>["region"],
        },
      })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store accepts all permitted public listing tag characters", async () => {
  const store = storeThatMustNotConnect();
  const validTags = [
    [],
    ["A"],
    ["tag.with.dots"],
    ["tag_with_underscores"],
    ["tag-with-hyphens"],
    ["A1._-z"],
    ["Case", "case"],
  ];
  for (const tags of validTags) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, tags } })),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }
});

test("Community Agent store rejects public listing tags with unsupported characters or duplicates", async () => {
  const store = storeThatMustNotConnect();
  const invalidTags = [
    ["tag,comma"],
    ["tag:colon"],
    ["tag+plus"],
    ["tag@host"],
    ["тег"],
    ["tag\nnewline"],
    ["same", "same"],
  ];
  for (const tags of invalidTags) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, tags } })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
});

test("Community Agent store enforces public listing tag count, length, and character boundaries", async () => {
  const store = storeThatMustNotConnect();
  const validTags: string[][] = [
    ["a".repeat(32)],
    Array.from({ length: 32 }, (_, index) => "tag" + index),
  ];
  for (const tags of validTags) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, tags } })),
      { message: "Database must not be reached for invalid heartbeat data." },
    );
  }

  const invalidTags = [
    ["a".repeat(33)],
    Array.from({ length: 33 }, (_, index) => "tag" + index),
    [""],
    ["contains space"],
    ["tag/with/slash"],
  ];
  for (const tags of invalidTags) {
    await assert.rejects(
      () => store.heartbeat(identity, heartbeat({ publicListing: { ...listing, tags } })),
      { name: "TypeError", message: "Invalid community Agent heartbeat." },
    );
  }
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
      parameters: { unsupportedOption: true },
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
          parameters: {},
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
  const fenceIndex = statements.findIndex(entry => entry.sql.includes("command.fenced_credential_rotated"));
  const unlistIndex = statements.findIndex(entry => entry.sql.includes("UPDATE community_servers SET is_listed = FALSE"));
  const insertIndex = statements.findIndex(entry => entry.sql.includes("INSERT INTO community_agent_credentials"));
  const auditIndex = statements.findIndex(entry => entry.sql.includes("agent.credential.rotated"));
  const commitIndex = statements.findIndex(entry => entry.sql === "COMMIT");
  assert.ok(statements[0]?.sql === "BEGIN");
  assert.ok(revokeIndex > 0);
  assert.ok(fenceIndex > revokeIndex);
  assert.ok(unlistIndex > fenceIndex);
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
  const fenceIndex = statements.findIndex(sql => sql.includes("command.fenced_credential_revoked"));
  const unlistIndex = statements.findIndex(sql => sql.includes("UPDATE community_servers SET is_listed = FALSE"));
  const commitIndex = statements.findIndex(sql => sql === "COMMIT");
  assert.equal(revoked, true);
  assert.ok(fenceIndex > 0);
  assert.ok(unlistIndex > fenceIndex);
  assert.ok(commitIndex > unlistIndex);
});


test("Community Agent polling expires queued and in-flight commands without redelivery ambiguity", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT process_generation FROM community_servers")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("SELECT credential_id FROM community_agent_credentials")) {
        return { rows: [{ credential_id: identity.credentialId }], rowCount: 1 };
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
  const serverLockIndex = statements.findIndex(sql => sql.includes("SELECT process_generation FROM community_servers"));
  const credentialLockIndex = statements.findIndex(sql => sql.includes("SELECT credential_id FROM community_agent_credentials"));
  assert.ok(serverLockIndex > 0, "poll must lock the server row first");
  assert.ok(credentialLockIndex > serverLockIndex, "poll must re-read and lock the credential after acquiring the server lock");
  assert.match(statements[serverLockIndex]!, /FOR UPDATE/);
  assert.match(statements[credentialLockIndex]!, /revoked_at IS NULL FOR UPDATE/);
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

test("duplicate Agent acknowledgement with a different reason code conflicts", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("WITH expired AS")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: [{
          status: "accepted",
          delivered_process_generation: generation,
          result_code: "accepted_originally",
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const duplicate = await store.acknowledgeCommand({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    accepted: true,
    reasonCode: "accepted_originally",
  });
  assert.equal(duplicate, "duplicate");
  const result = await store.acknowledgeCommand({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    accepted: true,
    reasonCode: "different_reason",
  });
  assert.equal(result, "conflict");
  assert.ok(statements.includes("ROLLBACK"));
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("VALUES ($1::uuid, 'command.acknowledged'")), false);
});

test("duplicate Agent result with a different result payload conflicts", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("WITH expired AS")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: [{
          status: "succeeded",
          delivered_process_generation: generation,
          result_code: "success_originally",
          safe_message: "completed normally",
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const duplicate = await store.reportCommandResult({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    state: "succeeded",
    resultCode: "success_originally",
    safeMessage: "completed normally",
  });
  assert.equal(duplicate, "duplicate");
  const result = await store.reportCommandResult({
    identity, processGeneration: generation,
    commandId: "45ac8d42-9a10-4a23-8f45-4f96bcf4e8d2",
    state: "succeeded",
    resultCode: "different_result",
    safeMessage: "different message",
  });
  assert.equal(result, "conflict");
  assert.ok(statements.includes("ROLLBACK"));
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("UPDATE community_server_commands SET status = $2")), false);
  assert.equal(statements.some(sql => sql.includes("VALUES ($1::uuid, $2, $3::uuid, $4)")), false);
});

test("Agent execution_indeterminate results expire commands instead of marking them failed", async () => {
  const statements: string[] = [];
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      statements.push(sql);
      calls.push({ sql, values });
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("WITH expired AS")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: [{ status: "running", delivered_process_generation: generation }], rowCount: 1 };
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
    state: "failed",
    resultCode: "execution_indeterminate",
    safeMessage: "Operation did not complete cleanly; inspect the server before retrying.",
  });
  assert.equal(result, "updated");
  const update = calls.find(call => call.sql.includes("UPDATE community_server_commands SET status = $2"));
  assert.ok(update);
  assert.equal(update.values[1], "expired");
  assert.equal(update.values[2], "execution_indeterminate");
  assert.match(update.sql, /'expired'/);
  const audit = calls.find(call => call.sql.includes("INSERT INTO community_server_audit_events") && call.sql.includes("VALUES ($1::uuid, $2, $3::uuid, $4)"));
  assert.ok(audit);
  assert.equal(audit.values[1], "command.execution_indeterminate");
  assert.equal(audit.values[3], "execution_indeterminate");
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.includes("ROLLBACK"), false);
});

test("retries of a committed indeterminate Agent result are acknowledged as duplicates", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT server.process_generation")) {
        return { rows: [{ process_generation: generation }], rowCount: 1 };
      }
      if (sql.includes("WITH expired AS")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: [{
          status: "expired",
          delivered_process_generation: generation,
          result_code: "execution_indeterminate",
          safe_message: null,
        }], rowCount: 1 };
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
    state: "failed",
    resultCode: "execution_indeterminate",
  });
  assert.equal(result, "duplicate");
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("UPDATE community_server_commands SET status = $2")), false);
  assert.equal(statements.some(sql => sql.includes("VALUES ($1::uuid, $2, $3::uuid, $4)")), false);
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
  assert.ok(statements.includes("COMMIT"), "expiry transition and audit event must commit");
  assert.equal(statements.includes("ROLLBACK"), false);
  assert.equal(statements.some(sql => sql.includes("SELECT command.status, command.delivered_process_generation")), false, "late result must stop after persisting expiry");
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
  assert.ok(statements.includes("COMMIT"), "expiry transition and audit event must commit");
  assert.equal(statements.includes("ROLLBACK"), false);
  assert.equal(statements.some(sql => sql.includes("SELECT command.status, command.delivered_process_generation")), false, "late result must stop after persisting expiry");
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
            parameters: {},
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
    parameters: {},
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

test("owner command idempotency rejects reuse of a key with a different operation", async () => {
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
            parameters: {},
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
    operation: "server.stop",
    parameters: {},
  });
  assert.deepEqual(conflict, {
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
    status: "conflict",
  });
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO community_server_commands")), false);
});

test("owner command creation returns conflict when another lifecycle command is active", async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: identity.communityServerId }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, operation, parameters FROM community_server_commands")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT command_id FROM community_server_commands")) {
        return { rows: [{ command_id: "a2b8c9d0-1111-4111-8111-111111111111" }], rowCount: 1 };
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
    idempotencyKey: "restart-new-key",
    operation: "server.restart",
    parameters: {},
  });
  assert.deepEqual(conflict, {
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
    status: "conflict",
  });
  const serverLock = statements.findIndex(sql => sql.includes("SELECT community_server_id FROM community_servers"));
  const priorLookup = statements.findIndex(sql => sql.includes("SELECT command_id, operation, parameters FROM community_server_commands"));
  const activeLookup = statements.findIndex(sql => sql.includes("SELECT command_id FROM community_server_commands"));
  assert.ok(serverLock >= 0 && priorLookup > serverLock && activeLookup > priorLookup);
  assert.ok(statements[activeLookup].includes("status IN ('queued','delivered','accepted','running')"));
  assert.ok(statements[activeLookup].includes("operation IN ('server.start','server.stop','server.restart','server.update')"));
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO community_server_commands")), false);
});




const integrationDatabaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL allows only one queued or active lifecycle command per server",
  { skip: !integrationDatabaseUrl },
  async () => {
    const schema = "psz_community_agent_concurrency_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: integrationDatabaseUrl,
      max: 6,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
        "058_community_owner_command_rate_limit.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      // Simulate the legacy queue shape: the old partial unique index permits one
      // in-flight lifecycle command, while multiple queued commands may accumulate.
      // Migration 061 must retain the in-flight command and expire every queued duplicate.
      const legacyServerId = randomUUID();
      const legacyProcessGeneration = randomUUID();
      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
        "VALUES ($1::uuid, 'psz-legacy-queue-owner', 'Legacy queue migration server', $2::uuid, 'running')",
        [legacyServerId, legacyProcessGeneration],
      );
      const legacyInFlightCommandId = randomUUID();
      const legacyOldestQueuedCommandId = randomUUID();
      const legacyLaterQueuedCommandId = randomUUID();
      await pool.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, created_at, expires_at) " +
        "VALUES " +
        "($1::uuid, $4::uuid, 'psz-legacy-queue-owner', 'legacy-in-flight', 'server.start', 'running', " +
        "clock_timestamp() - INTERVAL '3 seconds', clock_timestamp() + INTERVAL '10 minutes'), " +
        "($2::uuid, $4::uuid, 'psz-legacy-queue-owner', 'legacy-oldest-queued', 'server.stop', 'queued', " +
        "clock_timestamp() - INTERVAL '2 seconds', clock_timestamp() + INTERVAL '10 minutes'), " +
        "($3::uuid, $4::uuid, 'psz-legacy-queue-owner', 'legacy-later-queued', 'server.restart', 'queued', " +
        "clock_timestamp() - INTERVAL '1 second', clock_timestamp() + INTERVAL '10 minutes')",
        [legacyInFlightCommandId, legacyOldestQueuedCommandId, legacyLaterQueuedCommandId, legacyServerId],
      );
      // Also cover the no-in-flight branch: retain only the oldest queued command.
      const queuedOnlyServerId = randomUUID();
      const queuedOnlyOldestCommandId = randomUUID();
      const queuedOnlyLaterCommandId = randomUUID();
      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name) " +
        "VALUES ($1::uuid, 'psz-legacy-queue-owner', 'Legacy queued-only migration server')",
        [queuedOnlyServerId],
      );
      await pool.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, created_at, expires_at) " +
        "VALUES " +
        "($1::uuid, $3::uuid, 'psz-legacy-queue-owner', 'queued-only-oldest', 'server.start', 'queued', " +
        "clock_timestamp() - INTERVAL '2 seconds', clock_timestamp() + INTERVAL '10 minutes'), " +
        "($2::uuid, $3::uuid, 'psz-legacy-queue-owner', 'queued-only-later', 'server.restart', 'queued', " +
        "clock_timestamp() - INTERVAL '1 second', clock_timestamp() + INTERVAL '10 minutes')",
        [queuedOnlyOldestCommandId, queuedOnlyLaterCommandId, queuedOnlyServerId],
      );
      // Equal timestamps must be resolved deterministically by command_id,
      // independent of insertion order.
      const tiedServerId = randomUUID();
      const tiedLowerCommandId = "00000000-0000-4000-8000-000000000001";
      const tiedHigherCommandId = "00000000-0000-4000-8000-000000000002";
      const tiedCreatedAt = new Date("2026-01-01T00:00:00.000Z");
      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name) " +
        "VALUES ($1::uuid, 'psz-legacy-queue-owner', 'Tied timestamp migration server')",
        [tiedServerId],
      );
      await pool.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, created_at, expires_at) " +
        "VALUES " +
        "($1::uuid, $3::uuid, 'psz-legacy-queue-owner', 'tied-higher', 'server.stop', 'queued', $4::timestamptz, $5::timestamptz), " +
        "($2::uuid, $3::uuid, 'psz-legacy-queue-owner', 'tied-lower', 'server.start', 'queued', $4::timestamptz, $5::timestamptz)",
        [tiedHigherCommandId, tiedLowerCommandId, tiedServerId, tiedCreatedAt, new Date("2026-01-01T00:10:00.000Z")],
      );
      const lifecycleQueueMigration = await readFile(
        new URL("../migrations/061_community_lifecycle_queue_safety.sql", import.meta.url),
        "utf8",
      );
      await pool.query(lifecycleQueueMigration);
      const tiedStates = await pool.query<{
        command_id: string; status: string; result_code: string | null;
      }>(
        "SELECT command_id, status, result_code FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid ORDER BY command_id ASC",
        [tiedServerId],
      );
      assert.deepEqual(tiedStates.rows, [
        { command_id: tiedLowerCommandId, status: "queued", result_code: null },
        { command_id: tiedHigherCommandId, status: "expired", result_code: "command_superseded" },
      ]);
      // The post-migration partial unique index must reject a second queued lifecycle command.
      const tiedThirdCommandId = randomUUID();
      await assert.rejects(
        pool.query(
          "INSERT INTO community_server_commands " +
          "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, expires_at) " +
          "VALUES ($2::uuid, $1::uuid, 'psz-legacy-queue-owner', 'tied-third-command', 'server.restart', 'queued', " +
          "clock_timestamp() + INTERVAL '10 minutes')",
          [tiedServerId, tiedThirdCommandId],
        ),
        (error: unknown) => (error as { code?: string }).code === "23505",
      );

      const legacyStates = await pool.query<{ command_id: string; status: string; result_code: string | null }>(
        "SELECT command_id, status, result_code FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid ORDER BY created_at ASC",
        [legacyServerId],
      );
      assert.deepEqual(legacyStates.rows, [
        { command_id: legacyInFlightCommandId, status: "running", result_code: null },
        { command_id: legacyOldestQueuedCommandId, status: "expired", result_code: "command_superseded" },
        { command_id: legacyLaterQueuedCommandId, status: "expired", result_code: "command_superseded" },
      ]);
      const legacyAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND event_type = 'command.superseded_queue_safety_migration'",
        [legacyServerId],
      );
      assert.equal(legacyAudit.rows[0]?.count, "2");
      const legacyAuditDetails = await pool.query<{
        command_id: string; outcome_code: string | null;
      }>(
        "SELECT command_id, outcome_code FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid " +
        "AND event_type = 'command.superseded_queue_safety_migration' " +
        "ORDER BY command_id ASC",
        [legacyServerId],
      );
      assert.deepEqual(legacyAuditDetails.rows, [
        ...[legacyOldestQueuedCommandId, legacyLaterQueuedCommandId]
          .sort((left, right) => left.localeCompare(right))
          .map((command_id) => ({ command_id, outcome_code: "command_superseded" })),
      ]);

      const queuedOnlyStates = await pool.query<{
        command_id: string; status: string; result_code: string | null;
      }>(
        "SELECT command_id, status, result_code FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid ORDER BY created_at ASC",
        [queuedOnlyServerId],
      );
      assert.deepEqual(queuedOnlyStates.rows, [
        { command_id: queuedOnlyOldestCommandId, status: "queued", result_code: null },
        { command_id: queuedOnlyLaterCommandId, status: "expired", result_code: "command_superseded" },
      ]);
      const queuedOnlyAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND event_type = 'command.superseded_queue_safety_migration'",
        [queuedOnlyServerId],
      );
      assert.equal(queuedOnlyAudit.rows[0]?.count, "1");
      const queuedOnlyAuditDetails = await pool.query<{
        command_id: string; outcome_code: string | null;
      }>(
        "SELECT command_id, outcome_code FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid " +
        "AND event_type = 'command.superseded_queue_safety_migration' " +
        "ORDER BY command_id ASC",
        [queuedOnlyServerId],
      );
      assert.deepEqual(queuedOnlyAuditDetails.rows, [
        { command_id: queuedOnlyLaterCommandId, outcome_code: "command_superseded" },
      ]);

      // Re-running migration 061 must preserve state and must not duplicate audit events.
      await pool.query(lifecycleQueueMigration);
      const repeatedAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE event_type = 'command.superseded_queue_safety_migration' " +
        "AND community_server_id IN ($1::uuid, $2::uuid, $3::uuid)",
        [legacyServerId, queuedOnlyServerId, tiedServerId],
      );
      assert.equal(repeatedAudit.rows[0]?.count, "4");

      const repeatedLegacyStates = await pool.query<{
        command_id: string; status: string; result_code: string | null;
      }>(
        "SELECT command_id, status, result_code FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid ORDER BY created_at ASC",
        [legacyServerId],
      );
      assert.deepEqual(repeatedLegacyStates.rows, [
        { command_id: legacyInFlightCommandId, status: "running", result_code: null },
        { command_id: legacyOldestQueuedCommandId, status: "expired", result_code: "command_superseded" },
        { command_id: legacyLaterQueuedCommandId, status: "expired", result_code: "command_superseded" },
      ]);

      const repeatedQueuedOnlyStates = await pool.query<{
        command_id: string; status: string; result_code: string | null;
      }>(
        "SELECT command_id, status, result_code FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid ORDER BY created_at ASC",
        [queuedOnlyServerId],
      );
      assert.deepEqual(repeatedQueuedOnlyStates.rows, [
        { command_id: queuedOnlyOldestCommandId, status: "queued", result_code: null },
        { command_id: queuedOnlyLaterCommandId, status: "expired", result_code: "command_superseded" },
      ]);

      const store = new PostgresCommunityAgentStore(pool, {
        rateLimitPepper: "integration-test-rate-limit-pepper-32-bytes",
      });
      const accountId = "psz-concurrency-owner";
      const communityServerId = randomUUID();
      const credentialId = randomUUID();
      const processGeneration = randomUUID();
      const initialToken = "psza_" + randomBytes(32).toString("base64url");

      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
        "VALUES ($1::uuid, $2, 'Concurrency integration server', $3::uuid, 'running')",
        [communityServerId, accountId, processGeneration],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, $3)",
        [credentialId, communityServerId, createHash("sha256").update(initialToken).digest()],
      );

      const [first, second] = await Promise.all([
        store.createOwnerCommand({
          accountId,
          communityServerId,
          idempotencyKey: "concurrent-start",
          operation: "server.start",
        }),
        store.createOwnerCommand({
          accountId,
          communityServerId,
          idempotencyKey: "concurrent-restart",
          operation: "server.restart",
          parameters: {},
        }),
      ]);

      const queuedCreation = first.status === "queued" ? first : second.status === "queued" ? second : null;
      const conflictedCreation = first.status === "conflict" ? first : second.status === "conflict" ? second : null;
      assert.ok(queuedCreation !== null, "exactly one concurrent lifecycle request must be queued");
      assert.ok(conflictedCreation !== null, "the competing lifecycle request must conflict");
      assert.equal(conflictedCreation.commandId, queuedCreation.commandId);

      const identity = { communityServerId, credentialId };
      const [pollOne, pollTwo] = await Promise.all([
        store.pollCommand(identity, processGeneration),
        store.pollCommand(identity, processGeneration),
      ]);
      const delivered = [pollOne, pollTwo].filter(
        (command): command is Exclude<typeof command, null | "stale_generation"> => command !== null && command !== "stale_generation",
      );

      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.commandId, queuedCreation.commandId);

      const lifecycleConflict = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "after-delivery-stop",
        operation: "server.stop",
        parameters: {},
      });
      assert.deepEqual(lifecycleConflict, {
        commandId: delivered[0]!.commandId,
        status: "conflict",
      });

      const statusRefresh = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "status-refresh-during-lifecycle",
        operation: "server.status.refresh",
      });
      assert.equal(statusRefresh.status, "queued");

      // A lifecycle command on another community server must not be blocked by
      // the first server's active lifecycle command; the unique fence is per server.
      const secondCommunityServerId = randomUUID();
      await pool.query(
        "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) " +
        "VALUES ($1::uuid, $2, 'Independent lifecycle integration server')",
        [secondCommunityServerId, accountId],
      );
      const independentLifecycle = await store.createOwnerCommand({
        accountId,
        communityServerId: secondCommunityServerId,
        idempotencyKey: "independent-server-start",
        operation: "server.start",
      });
      assert.equal(independentLifecycle.status, "queued");
      const activeLifecycleCount = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_commands " +
        "WHERE community_server_id IN ($1::uuid, $2::uuid) " +
        "AND status IN ('queued','delivered','accepted','running') " +
        "AND operation IN ('server.start','server.stop','server.restart','server.update')",
        [communityServerId, secondCommunityServerId],
      );
      assert.equal(activeLifecycleCount.rows[0]?.count, "2");

      const acknowledged = await store.acknowledgeCommand({
        identity,
        processGeneration,
        commandId: delivered[0]!.commandId,
        accepted: true,
      });
      assert.equal(acknowledged, "updated");

      // The accepted state must continue to reserve this server's lifecycle slot.
      const acceptedLifecycleConflict = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "after-accepted-lifecycle",
        operation: "server.stop",
      });
      assert.deepEqual(acceptedLifecycleConflict, {
        commandId: delivered[0]!.commandId,
        status: "conflict",
      });

      const runningResult = await store.reportCommandResult({
        identity,
        processGeneration,
        commandId: delivered[0]!.commandId,
        state: "running",
      });
      assert.equal(runningResult, "updated");

      // The running state must also retain the lifecycle slot until a terminal transition.
      const runningLifecycleConflict = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "after-running-lifecycle",
        operation: "server.restart",
      });
      assert.deepEqual(runningLifecycleConflict, {
        commandId: delivered[0]!.commandId,
        status: "conflict",
      });

      const indeterminateInput = {
        identity,
        processGeneration,
        commandId: delivered[0]!.commandId,
        state: "failed" as const,
        resultCode: "execution_indeterminate",
        safeMessage: "Operation did not complete cleanly; inspect the server before retrying.",
      };
      // Simulate the database committing successfully while the connection drops before
      // the application receives the COMMIT response. The first call must be treated as unknown;
      // retrying the same result must discover the committed terminal state without a second audit.
      let loseCommitResponse = true;
      const ambiguousCommitPool = {
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql: string, values?: unknown[]) {
              const result = await client.query(sql, values as never);
              if (sql === "COMMIT" && loseCommitResponse) {
                loseCommitResponse = false;
                throw new Error("simulated lost COMMIT response");
              }
              return result;
            },
            release() { client.release(); },
          };
        },
      } as unknown as Pool;
      const ambiguousCommitStore = new PostgresCommunityAgentStore(ambiguousCommitPool, {
        rateLimitPepper: "integration-test-rate-limit-pepper-32-bytes",
      });
      await assert.rejects(
        ambiguousCommitStore.reportCommandResult(indeterminateInput),
        /simulated lost COMMIT response/,
      );
      assert.equal(loseCommitResponse, false);
      const indeterminateRetry = await store.reportCommandResult(indeterminateInput);
      assert.equal(indeterminateRetry, "duplicate");

      const persistedIndeterminate = await pool.query<{
        status: string; result_code: string; safe_message: string;
      }>(
        "SELECT status, result_code, safe_message FROM community_server_commands WHERE command_id = $1::uuid",
        [delivered[0]!.commandId],
      );
      assert.deepEqual(persistedIndeterminate.rows[0], {
        status: "expired",
        result_code: "execution_indeterminate",
        safe_message: indeterminateInput.safeMessage,
      });
      const indeterminateAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type = 'command.execution_indeterminate'",
        [communityServerId, delivered[0]!.commandId],
      );
      assert.equal(Number(indeterminateAudit.rows[0]?.count), 1, "retry must not duplicate the audit event");

      const states = await pool.query<{ status: string; count: string }>(
        "SELECT status, count(*)::text AS count FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid GROUP BY status ORDER BY status",
        [communityServerId],
      );
      assert.deepEqual(
        Object.fromEntries(states.rows.map(row => [row.status, Number(row.count)])),
        { expired: 1, queued: 1 },
      );

      const expiredLifecycle = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "expired-lifecycle-command",
        operation: "server.stop",
      });
      assert.equal(expiredLifecycle.status, "queued");

      await pool.query(
        "UPDATE community_server_commands SET created_at = clock_timestamp() - INTERVAL '2 seconds', " +
        "expires_at = clock_timestamp() - INTERVAL '1 second' " +
        "WHERE command_id = $1::uuid",
        [expiredLifecycle.commandId],
      );

      // A new owner request itself must expire the old lifecycle command; no Agent poll
      // is required to release the unique lifecycle slot.
      const retry = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "post-expiry-restart",
        operation: "server.restart",
        parameters: {},
      });
      assert.equal(retry.status, "queued");
      const idempotentRetry = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "post-expiry-restart",
        operation: "server.restart",
        parameters: {},
      });
      assert.deepEqual(idempotentRetry, { commandId: retry.commandId, status: "existing" });

      const expiredStates = await pool.query<{
        status: string; result_code: string; count: string;
      }>(
        "SELECT status, result_code, count(*)::text AS count FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid AND status = 'expired' " +
        "GROUP BY status, result_code ORDER BY result_code",
        [communityServerId],
      );
      assert.deepEqual(
        Object.fromEntries(expiredStates.rows.map(row => [row.result_code, {
          status: row.status,
          count: Number(row.count),
        }])),
        {
          command_expired: { status: "expired", count: 1 },
          execution_indeterminate: { status: "expired", count: 1 },
        },
      );

      const expiryEvents = await pool.query<{ event_type: string; count: string }>(
        "SELECT event_type, count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND event_type IN " +
        "('command.expired_before_delivery','command.expired_indeterminate') " +
        "GROUP BY event_type ORDER BY event_type",
        [communityServerId],
      );
      assert.deepEqual(
        Object.fromEntries(expiryEvents.rows.map(row => [row.event_type, Number(row.count)])),
        {
          "command.expired_before_delivery": 1,
        },
      );

      const expiredLifecycleRow = await pool.query<{ status: string; result_code: string }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [expiredLifecycle.commandId],
      );
      assert.deepEqual(expiredLifecycleRow.rows[0], {
        status: "expired",
        result_code: "command_expired",
      });
      const expiredLifecycleAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type = 'command.expired_before_delivery'",
        [communityServerId, expiredLifecycle.commandId],
      );
      assert.equal(expiredLifecycleAudit.rows[0]?.count, "1");

      const createExpiredDeliveredCommand = async (label: string) => {
        const lateServerId = randomUUID();
        const lateCredentialId = randomUUID();
        const lateGeneration = randomUUID();
        const lateToken = "psza_" + randomBytes(32).toString("base64url");
        await pool.query(
          "INSERT INTO community_servers " +
          "(community_server_id, owner_account_id, display_name, process_generation, server_process_state) " +
          "VALUES ($1::uuid, $2, $3, $4::uuid, 'running')",
          [lateServerId, accountId, label, lateGeneration],
        );
        await pool.query(
          "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
          "VALUES ($1::uuid, $2::uuid, $3)",
          [lateCredentialId, lateServerId, createHash("sha256").update(lateToken).digest()],
        );
        const lateIdentity = { communityServerId: lateServerId, credentialId: lateCredentialId };
        const created = await store.createOwnerCommand({
          accountId,
          communityServerId: lateServerId,
          idempotencyKey: label,
          operation: "server.restart",
          parameters: {},
        });
        assert.equal(created.status, "queued");
        const delivery = await store.pollCommand(lateIdentity, lateGeneration);
        assert.ok(delivery !== null && delivery !== "stale_generation");
        assert.equal(delivery.commandId, created.commandId);
        await pool.query(
          "UPDATE community_server_commands SET created_at = clock_timestamp() - INTERVAL '2 seconds', " +
          "expires_at = clock_timestamp() - INTERVAL '1 second' " +
          "WHERE command_id = $1::uuid",
          [created.commandId],
        );
        return { lateIdentity, lateGeneration, commandId: created.commandId, lateServerId };
      };

      const lateAckCommand = await createExpiredDeliveredCommand("late-ack-integration");
      const lateAckResult = await store.acknowledgeCommand({
        identity: lateAckCommand.lateIdentity,
        processGeneration: lateAckCommand.lateGeneration,
        commandId: lateAckCommand.commandId,
        accepted: true,
      });
      assert.equal(lateAckResult, "conflict");
      const lateAckPersisted = await pool.query<{ status: string; result_code: string }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [lateAckCommand.commandId],
      );
      assert.deepEqual(lateAckPersisted.rows[0], {
        status: "expired",
        result_code: "execution_indeterminate",
      });
      const lateAckAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type = 'command.expired_indeterminate'",
        [lateAckCommand.lateServerId, lateAckCommand.commandId],
      );
      assert.equal(lateAckAudit.rows[0]?.count, "1");

      const lateResultCommand = await createExpiredDeliveredCommand("late-result-integration");
      const lateResult = await store.reportCommandResult({
        identity: lateResultCommand.lateIdentity,
        processGeneration: lateResultCommand.lateGeneration,
        commandId: lateResultCommand.commandId,
        state: "succeeded",
      });
      assert.equal(lateResult, "conflict");
      const lateResultPersisted = await pool.query<{ status: string; result_code: string }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [lateResultCommand.commandId],
      );
      assert.deepEqual(lateResultPersisted.rows[0], {
        status: "expired",
        result_code: "execution_indeterminate",
      });
      const lateResultAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type = 'command.expired_indeterminate'",
        [lateResultCommand.lateServerId, lateResultCommand.commandId],
      );
      assert.equal(lateResultAudit.rows[0]?.count, "1");

      const firstRedelivery = await store.pollCommand(identity, processGeneration);
      const secondRedelivery = await store.pollCommand(identity, processGeneration);
      const redeliveredCommands = [firstRedelivery, secondRedelivery].filter(
        (command): command is Exclude<typeof command, null | "stale_generation"> =>
          command !== null && command !== "stale_generation",
      );
      assert.deepEqual(
        redeliveredCommands.map(command => command.commandId).sort(),
        [retry.commandId, statusRefresh.commandId].sort(),
      );

      // Credential rotation must immediately fence the old token from command completion.
      const replacementToken = "psza_" + randomBytes(32).toString("base64url");
      const replacementCredentialId = randomUUID();
      await store.rotateOwnerAgentCredential({
        accountId,
        communityServerId,
        credentialId: replacementCredentialId,
        tokenDigest: createHash("sha256").update(replacementToken).digest("hex"),
      });
      assert.equal(await store.authenticateAgent(initialToken), null);
      const replacementIdentity = await store.authenticateAgent(replacementToken);
      assert.deepEqual(replacementIdentity, { communityServerId, credentialId: replacementCredentialId });

      const staleCredentialAck = await store.acknowledgeCommand({
        identity,
        processGeneration,
        commandId: retry.commandId,
        accepted: true,
      });
      assert.equal(staleCredentialAck, "not_found");

      const credentialFencedCommand = await pool.query<{
        status: string; result_code: string;
      }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [retry.commandId],
      );
      assert.deepEqual(credentialFencedCommand.rows[0], {
        status: "expired",
        result_code: "execution_indeterminate",
      });
      const credentialFencingAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type = 'command.fenced_credential_rotated'",
        [communityServerId, retry.commandId],
      );
      assert.equal(credentialFencingAudit.rows[0]?.count, "1");

      const generationCommand = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "process-generation-fencing",
        operation: "server.restart",
      });
      assert.equal(generationCommand.status, "queued");
      const generationDelivery = await store.pollCommand(replacementIdentity!, processGeneration);
      assert.ok(generationDelivery !== null && generationDelivery !== "stale_generation");
      assert.equal(generationDelivery.commandId, generationCommand.commandId);

      const nextGeneration = randomUUID();
      const newGenerationHeartbeat = await store.heartbeat(
        replacementIdentity!,
        heartbeat({
          processGeneration: nextGeneration,
          sequence: 1,
          publicListing: { ...listing, enabled: false },
        }),
      );
      assert.equal(newGenerationHeartbeat.status, "accepted");

      const fencedCommand = await pool.query<{
        status: string; result_code: string;
      }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [generationCommand.commandId],
      );
      assert.deepEqual(fencedCommand.rows[0], {
        status: "expired",
        result_code: "execution_indeterminate",
      });
      const fencingAudit = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type = 'command.fenced_process_generation_changed'",
        [communityServerId, generationCommand.commandId],
      );
      assert.equal(fencingAudit.rows[0]?.count, "1");

      const credentialState = await pool.query<{
        active_credentials: string; is_listed: boolean;
      }>(
        "SELECT count(*) FILTER (WHERE credential.revoked_at IS NULL)::text AS active_credentials, " +
        "server.is_listed FROM community_servers AS server " +
        "LEFT JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid GROUP BY server.is_listed",
        [communityServerId],
      );
      assert.deepEqual(credentialState.rows[0], { active_credentials: "1", is_listed: false });

      // Race a command ACK against credential rotation. The server-row lock is the
      // serialization point: either ACK commits first, or rotation fences the ACK.
      const raceCommand = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "credential-rotation-ack-race",
        operation: "server.restart",
      });
      assert.equal(raceCommand.status, "queued");
      const raceDelivery = await store.pollCommand(replacementIdentity!, nextGeneration);
      assert.ok(raceDelivery !== null && raceDelivery !== "stale_generation");
      assert.equal(raceDelivery.commandId, raceCommand.commandId);

      const finalToken = "psza_" + randomBytes(32).toString("base64url");
      const finalCredentialId = randomUUID();
      const [raceAck] = await Promise.all([
        store.acknowledgeCommand({
          identity: replacementIdentity!,
          processGeneration: nextGeneration,
          commandId: raceCommand.commandId,
          accepted: true,
        }),
        store.rotateOwnerAgentCredential({
          accountId,
          communityServerId,
          credentialId: finalCredentialId,
          tokenDigest: createHash("sha256").update(finalToken).digest("hex"),
        }),
      ]);
      assert.ok(raceAck === "updated" || raceAck === "not_found");
      assert.equal(await store.authenticateAgent(replacementToken), null);
      assert.deepEqual(await store.authenticateAgent(finalToken), {
        communityServerId,
        credentialId: finalCredentialId,
      });
      const raceState = await pool.query<{ status: string }>(
        "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
        [raceCommand.commandId],
      );
      assert.equal(raceState.rows[0]?.status, "expired");

      // Race a terminal Agent result against credential rotation. The same server-row
      // lock must ensure either the result commits first or rotation fences the command.
      const resultRaceCommand = await store.createOwnerCommand({
        accountId,
        communityServerId,
        idempotencyKey: "credential-rotation-result-race",
        operation: "server.restart",
      });
      assert.equal(resultRaceCommand.status, "queued");
      const resultRaceDelivery = await store.pollCommand(
        { communityServerId, credentialId: finalCredentialId },
        nextGeneration,
      );
      assert.ok(resultRaceDelivery !== null && resultRaceDelivery !== "stale_generation");
      assert.equal(resultRaceDelivery.commandId, resultRaceCommand.commandId);
      const resultRaceAck = await store.acknowledgeCommand({
        identity: { communityServerId, credentialId: finalCredentialId },
        processGeneration: nextGeneration,
        commandId: resultRaceCommand.commandId,
        accepted: true,
      });
      assert.equal(resultRaceAck, "updated");

      const lastToken = "psza_" + randomBytes(32).toString("base64url");
      const lastCredentialId = randomUUID();
      const [raceResult] = await Promise.all([
        store.reportCommandResult({
          identity: { communityServerId, credentialId: finalCredentialId },
          processGeneration: nextGeneration,
          commandId: resultRaceCommand.commandId,
          state: "succeeded",
          resultCode: "ok",
        }),
        store.rotateOwnerAgentCredential({
          accountId,
          communityServerId,
          credentialId: lastCredentialId,
          tokenDigest: createHash("sha256").update(lastToken).digest("hex"),
        }),
      ]);
      assert.ok(raceResult === "updated" || raceResult === "not_found");
      assert.deepEqual(await store.authenticateAgent(lastToken), {
        communityServerId,
        credentialId: lastCredentialId,
      });
      const resultRaceState = await pool.query<{
        status: string; result_code: string | null;
      }>(
        "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
        [resultRaceCommand.commandId],
      );
      assert.ok(
        (raceResult === "updated" && resultRaceState.rows[0]?.status === "succeeded" &&
          resultRaceState.rows[0]?.result_code === "ok") ||
        (raceResult === "not_found" && resultRaceState.rows[0]?.status === "expired" &&
          resultRaceState.rows[0]?.result_code === "execution_indeterminate"),
      );
      const resultRaceAudit = await pool.query<{ event_type: string; count: string }>(
        "SELECT event_type, count(*)::text AS count FROM community_server_audit_events " +
        "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
        "AND event_type IN ('command.result', 'command.fenced_credential_rotated') " +
        "GROUP BY event_type",
        [communityServerId, resultRaceCommand.commandId],
      );
      assert.equal(resultRaceAudit.rows.reduce((sum, row) => sum + Number(row.count), 0), 1);
      assert.equal(
        resultRaceAudit.rows[0]?.event_type,
        raceResult === "updated" ? "command.result" : "command.fenced_credential_rotated",
      );
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);

test(
  "PostgreSQL rate limits serialize concurrent requests and isolate scopes and actions",
  { skip: !integrationDatabaseUrl },
  async () => {
    const schema = "psz_community_agent_rate_limit_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: integrationDatabaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: integrationDatabaseUrl,
      max: 8,
      options: "-c search_path=" + schema,
    });
    const pepper = "integration-test-rate-limit-pepper-32-bytes";
    const scopeValue = "trusted-client-concurrency-test";
    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "060_community_agent_auth_rate_limit.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }
      const store = new PostgresCommunityAgentStore(pool, {
        rateLimitPepper: pepper,
        rateLimitWindowSeconds: 60,
      });
      const decisions = await Promise.all(
        Array.from({ length: 12 }, () => store.consumeRateLimit({
          scopeType: "client",
          scopeValue,
          action: "agent_auth",
          maxRequests: 5,
        })),
      );
      assert.equal(decisions.filter(Boolean).length, 5);
      assert.equal(decisions.filter(value => !value).length, 7);

      const otherScope = await store.consumeRateLimit({
        scopeType: "client",
        scopeValue: scopeValue + "-other",
        action: "agent_auth",
        maxRequests: 5,
      });
      const otherAction = await store.consumeRateLimit({
        scopeType: "client",
        scopeValue,
        action: "pairing_redeem",
        maxRequests: 5,
      });
      assert.equal(otherScope, true, "a different client must have an independent bucket");
      assert.equal(otherAction, true, "a different action must have an independent bucket");

      const scopeHash = createHash("sha256").update(pepper, "utf8")
        .update("\0").update(scopeValue, "utf8").digest("hex");
      const persisted = await pool.query<{ request_count: number; scope_hash: string }>(
        "SELECT request_count, scope_hash FROM community_agent_rate_limit_buckets " +
        "WHERE scope_type = 'client' AND action = 'agent_auth' AND scope_hash = $1",
        [scopeHash],
      );
      assert.equal(persisted.rows[0]?.request_count, 12);
      assert.equal(persisted.rows[0]?.scope_hash, scopeHash);
      assert.equal(persisted.rows.some(row => row.scope_hash.includes(scopeValue)), false);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);