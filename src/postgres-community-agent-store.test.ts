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
  assert.equal(servers[0]?.publicListing.enabled, false);
  assert.equal(servers[0]?.publicListing.address, null);
});
