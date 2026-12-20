import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresApiRuntime } from "./postgres-api-runtime.js";
import { createServiceRequestSigner } from "./service-request-auth.js";
import { createJoseAdmissionGrantVerifier, createJoseAdmissionGrantIssuer } from "./jose-admission.js";

const secret = "a-secret-value-that-is-at-least-thirty-two-characters";
const admissionKeyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const admissionKey = admissionKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const admissionPublicKey = admissionKeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
function config() {
  return {
    pool: {} as Pool,
    publicOrigin: "https://api.example",
    allowedOrigins: ["https://game.example"],
    steamPublisherApiKey: "steam-publisher-api-key-at-least-20",
    steamAppId: 480,
    sessionBindingPepper: secret,
    csrfSecret: secret,
    steamRateLimitPepper: secret,
    sessionRateLimitPepper: secret,
    accountLinkRateLimitPepper: secret,
    communityAgentRateLimitPepper: secret,
    admissionGrantPrivateKeyPem: admissionKey,
    admissionGrantKeyId: "admission-v1",
    admissionGrantIssuer: "https://api.example",
    admissionGrantAudience: "psz-dedicated-admission",
    admissionGrantLifetimeSeconds: 90,
    admissionProtocolVersion: 1,
    admissionTokenEncryptionKey: new Uint8Array(32).fill(7),
    matchmakerServiceKeyId: "matchmaker-v1",
    matchmakerServiceSecret: secret,
    serverOrchestratorServiceKeyId: "orchestrator-v1",
    serverOrchestratorServiceSecret: secret,
    serverHeartbeatMaxAgeSeconds: 30,
    serverProvisioningTimeoutSeconds: 300,
    dedicatedServerServiceKeys: [{
      keyId: "server-v1",
      serverInstanceId: "10000000-0000-4000-8000-000000000001",
      secret,
    }],
    getTrustedClientKey: () => "test-client",
  };
}

test("PostgreSQL runtime composes all routes and can start its Node listener", async () => {
  const runtime = await createPostgresApiRuntime(config());
  runtime.server.listen(0, "127.0.0.1");
  await once(runtime.server, "listening");
  const address = runtime.server.address();
  assert.ok(address && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health/live`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
    assert.equal(typeof runtime.services.sessions.issue, "function");
    assert.equal(typeof runtime.services.steamAuth.authenticate, "function");
    assert.equal(typeof runtime.services.accountLinking.start, "function");
  } finally {
    runtime.server.close();
    await once(runtime.server, "close");
  }
});

test("runtime rejects missing production secrets and non-HTTPS origins", async () => {
  await assert.rejects(() => createPostgresApiRuntime({ ...config(), csrfSecret: "short" }));
  await assert.rejects(() => createPostgresApiRuntime({ ...config(), publicOrigin: "http://api.example" }));
});

test("orchestrator routes stay disabled without the separate key pair", async () => {
  const {
    serverOrchestratorServiceKeyId: ignoredKeyId,
    serverOrchestratorServiceSecret: ignoredSecret,
    ...withoutOrchestrator
  } = config();
  void ignoredKeyId;
  void ignoredSecret;
  const runtime = await createPostgresApiRuntime(withoutOrchestrator);
  const response = await runtime.application(new Request("https://api.example/internal/servers/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      providerServerId: "provider-server-disabled",
      region: "europe",
      buildId: "psz-0.1.0",
      gamePort: 7777,
      maxPlayers: 16,
    }),
  }));
  assert.equal(response.status, 404);
  await assert.rejects(() => createPostgresApiRuntime({
    ...withoutOrchestrator,
    serverOrchestratorServiceKeyId: "orchestrator-v1",
  }));
});

test("runtime registers the private reservation endpoint and rejects unauthenticated callers", async () => {
  const runtime = await createPostgresApiRuntime(config());
  const response = await runtime.application(new Request("https://api.example/internal/reservations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "steam", platformProof: "aabbcc" }),
  }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "SERVICE_AUTH_REQUIRED" });
  const playerGrant = await runtime.application(new Request("https://api.example/v1/admission/grant", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://game.example" },
    body: JSON.stringify({ buildId: "psz-0.1.0", protocolVersion: 1 }),
  }));
  assert.equal(playerGrant.status, 401);
  assert.deepEqual(await playerGrant.json(), { error: "AUTHENTICATION_REQUIRED" });
  const redeem = await runtime.application(new Request("https://api.example/internal/admission/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "signed" }),
  }));
  assert.equal(redeem.status, 401);
  assert.deepEqual(await redeem.json(), { error: "PROCESS_AUTH_REQUIRED" });
  const matchmaking = await runtime.application(new Request("https://api.example/v1/matchmaking/tickets", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://game.example" },
    body: JSON.stringify({ requestId: "request-1", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0" }),
  }));
  assert.equal(matchmaking.status, 401);
  assert.deepEqual(await matchmaking.json(), { error: "AUTHENTICATION_REQUIRED" });
  const allocation = await runtime.application(new Request("https://api.example/internal/matches/allocate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      matchId: "match-1",
      region: "europe",
      buildId: "psz-0.1.0",
      accountIds: ["psz-account-1"],
      allocationRequestIds: ["allocation-1"],
      expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
    }),
  }));
  assert.equal(allocation.status, 401);
  assert.deepEqual(await allocation.json(), { error: "SERVICE_AUTH_REQUIRED" });
  const heartbeat = await runtime.application(new Request("https://api.example/internal/servers/heartbeat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sequence: 1, status: "ready", currentPlayers: 0 }),
  }));
  assert.equal(heartbeat.status, 401);
  assert.deepEqual(await heartbeat.json(), { error: "SERVER_CREDENTIAL_REQUIRED" });
  const registration = await runtime.application(new Request("https://api.example/internal/servers/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      providerServerId: "provider-server-1",
      region: "europe",
      buildId: "psz-0.1.0",
      gamePort: 7777,
      maxPlayers: 16,
    }),
  }));
  assert.equal(registration.status, 401);
  assert.deepEqual(await registration.json(), { error: "SERVICE_AUTH_REQUIRED" });
});

test("runtime issues a signed grant only after HMAC, Steam verification, account lookup and live allocation", async () => {
  let protectedGrantToken: string | undefined;
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("INSERT INTO service_request_nonces")) {
        return { rows: [{ nonce: params[1] }], rowCount: 1 };
      }
      if (sql.includes("SELECT account_id FROM account_platform_identities")) {
        assert.deepEqual(params, ["steam", "76561198000000001"]);
        return { rows: [{ account_id: "psz-account-1001" }], rowCount: 1 };
      }
      if (sql.includes("SELECT allocation.allocation_request_id")) {
        assert.deepEqual(params, ["psz-account-1001", 30]);
        return { rows: [{
          allocation_request_id: "allocation-request-1001",
          match_id: "match-1001",
          server_instance_id: "server-instance-1001",
          server_process_generation: "1",
        }], rowCount: 1 };
      }
      throw new Error("Unexpected SQL in reservation runtime test: " + sql);
    },
    async connect() {
      return {
        async query(sql: string, params: unknown[] = []) {
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("FROM server_instances WHERE server_instance_id::text = $1")) {
            return { rows: [{ status: "allocated", heartbeat_fresh: true, process_generation: "1" }], rowCount: 1 };
          }
          if (sql.includes("FROM match_allocations") && sql.includes("allocation_request_id = $1")) {
            return { rows: [{ allocation_request_id: params[0] }], rowCount: 1 };
          }
          if (sql.includes("INSERT INTO admission_reservations")) {
            protectedGrantToken = String(params[8]);
            return { rows: [{ reservation_id: params[0] }], rowCount: 1 };
          }
          throw new Error("Unexpected client SQL in reservation runtime test: " + sql);
        },
        release() {},
      };
    },
  } as unknown as Pool;
  const runtime = await createPostgresApiRuntime({
    ...config(),
    pool,
    steamTicketFetcher: async () => new Response(JSON.stringify({
      response: { params: { result: "OK", steamid: "76561198000000001" } },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const body = JSON.stringify({ provider: "steam", platformProof: "aabbcc" });
  const path = "/internal/reservations";
  const signer = createServiceRequestSigner({
    keyId: "matchmaker-v1",
    secret,
  });
  const signature = signer.sign({ method: "POST", path, body });
  const response = await runtime.application(new Request("https://api.example" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-psz-service-key-id": signature.keyId,
      "x-psz-service-timestamp": signature.timestamp,
      "x-psz-service-nonce": signature.nonce,
      "x-psz-service-signature": signature.signature,
    },
    body,
  }));
  assert.equal(response.status, 200);
  const issued = await response.json() as {
    reservationId: string; token: string; expiresAtSeconds: number;
  };
  assert.equal(typeof issued.reservationId, "string");
  assert.equal(typeof issued.token, "string");
  assert.equal(typeof issued.expiresAtSeconds, "number");
  assert.ok(protectedGrantToken);
  assert.notEqual(protectedGrantToken, issued.token);

  const verifier = await createJoseAdmissionGrantVerifier({
    publicKeyPem: admissionPublicKey,
    issuer: "https://api.example",
    audience: "psz-dedicated-admission",
  });
  const verified = await verifier.verify(issued.token);
  assert.equal(verified.status, "verified");
  if (verified.status === "verified") {
    const claims = verified.payload as Record<string, unknown>;
    assert.equal(claims.sub, "psz-account-1001");
    assert.equal(claims.match_id, "match-1001");
    assert.equal(claims.server_instance_id, "server-instance-1001");
    assert.equal(claims.reservation_id, issued.reservationId);
    assert.equal(claims.identity_provider, "steam");
    assert.equal(claims.identity_subject, "76561198000000001");
  }
});

test("runtime redeems a signed grant only for the Dedicated Server identity bound into it", async () => {
  const serverInstanceId = "10000000-0000-4000-8000-000000000001";
  const sqlCalls: string[] = [];
  const pool = {
    async query(sql: string) {
      sqlCalls.push(sql);
      if (sql.includes("INSERT INTO service_request_nonces")) {
        return { rows: [{ nonce: "claimed" }], rowCount: 1 };
      }
      if (sql.includes("admission_credential_hash")) {
        return { rows: [{ process_generation: "1" }], rowCount: 1 };
      }
      throw new Error("Unexpected pool query: " + sql);
    },
    async connect() {
      return {
        async query(sql: string) {
          sqlCalls.push(sql);
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
          if (sql.includes("SELECT process_generation, status FROM server_instances")) {
            return { rows: [{ process_generation: "1", status: "allocated" }], rowCount: 1 };
          }
          if (sql.includes("UPDATE admission_reservations")) {
            return { rows: [{ reservation_id: "reservation-runtime-1" }], rowCount: 1 };
          }
          if (sql.includes("INSERT INTO consumed_admission_grants")) {
            return { rows: [], rowCount: 1 };
          }
          throw new Error("Unexpected client query: " + sql);
        },
        release() {},
      };
    },
  } as unknown as Pool;
  const runtimeConfig = config();
  const runtime = await createPostgresApiRuntime({ ...runtimeConfig, pool });
  const now = Math.floor(Date.now() / 1000);
  const signer = await createJoseAdmissionGrantIssuer({
    privateKeyPem: admissionKey,
    keyId: "admission-v1",
    issuer: "https://api.example",
    audience: "psz-dedicated-admission",
    maxGrantLifetimeSeconds: 90,
  });
  const token = await signer.sign({
    iss: "https://api.example",
    aud: "psz-dedicated-admission",
    sub: "psz-account-1001",
    jti: "grant-runtime-1",
    iat: now,
    nbf: now,
    exp: now + 60,
    match_id: "match-runtime-1",
    server_instance_id: serverInstanceId,
    server_process_generation: 1,
    reservation_id: "reservation-runtime-1",
    identity_provider: "steam",
    identity_subject: "76561198000000001",
    protocol_version: 1,
  });
  const path = "/internal/admission/redeem";
  const body = JSON.stringify({ token });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = {
    "x-psz-server-instance-id": serverInstanceId,
    "x-psz-process-credential": "pszproc_" + "A".repeat(43),
    "x-psz-process-timestamp": timestamp,
    "x-psz-process-nonce": "runtime-process-nonce-0000000001",
  };
  const response = await runtime.application(new Request("https://api.example" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-psz-server-instance-id": headers["x-psz-server-instance-id"],
      "x-psz-process-credential": headers["x-psz-process-credential"],
      "x-psz-process-timestamp": headers["x-psz-process-timestamp"],
      "x-psz-process-nonce": headers["x-psz-process-nonce"],
    },
    body,
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    admitted: true,
    accountId: "psz-account-1001",
    reservationId: "reservation-runtime-1",
  });
  assert.ok(sqlCalls.some(sql => sql.includes("UPDATE admission_reservations")));
  assert.ok(sqlCalls.some(sql => sql.includes("INSERT INTO consumed_admission_grants")));
});


test("runtime enables Apple and Google first-login routes only with configured audiences", async () => {
  const runtime = await createPostgresApiRuntime({
    ...config(),
    appleIdTokenAudience: "com.example.psz",
    googleIdTokenAudience: "psz-android-client-id.apps.googleusercontent.com",
  });
  assert.equal(typeof runtime.services.appleMobileAuth?.createChallenge, "function");
  assert.equal(typeof runtime.services.googleMobileAuth?.createChallenge, "function");
  assert.equal((await runtime.application(new Request("https://api.example/v1/auth/apple", {
    method: "GET",
  }))).status, 405);
  assert.equal((await runtime.application(new Request("https://api.example/v1/auth/google/challenge", {
    method: "GET",
  }))).status, 405);

  const disabled = await createPostgresApiRuntime(config());
  assert.equal(disabled.services.appleMobileAuth, undefined);
  assert.equal(disabled.services.googleMobileAuth, undefined);
  assert.equal((await disabled.application(new Request("https://api.example/v1/auth/apple/challenge", {
    method: "POST",
  }))).status, 404);
});

test("Community Agent routes are mounted and reject unauthenticated or malformed enrollment", async () => {
  const runtime = await createPostgresApiRuntime(config());
  const pairing = await runtime.application(new Request("https://api.example/v1/community-agent/pairing-challenges", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://game.example" },
    body: JSON.stringify({ serverLabel: "Community VPS" }),
  }));
  assert.equal(pairing.status, 401);
  assert.deepEqual(await pairing.json(), { error: "AUTHENTICATION_REQUIRED" });

  const enrollment = await runtime.application(new Request("https://api.example/v1/community-agent/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode: "not-a-valid-pairing-code" }),
  }));
  assert.equal(enrollment.status, 400);
  assert.deepEqual(await enrollment.json(), { error: "INVALID_REQUEST_BODY" });

  const heartbeat = await runtime.application(new Request("https://api.example/v1/community-agent/heartbeat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      protocolVersion: 1,
      agentVersion: "1.0.0",
      processGeneration: "10000000-0000-4000-8000-000000000001",
      sequence: 1,
      processState: "running",
    }),
  }));
  assert.equal(heartbeat.status, 401);
  assert.deepEqual(await heartbeat.json(), { error: "AGENT_AUTH_REQUIRED" });
});


test("runtime exposes only the PostgreSQL-backed public directory route", async () => {
  let stored: unknown;
  let sourceQueries = 0;
  const row = {
    community_server_id: "b5a64d52-65bc-4d37-a86e-ef55d2475e1a",
    display_name: "Europe Alpha",
    public_address: "game.example.org",
    game_port: 27015,
    query_port: 27016,
    current_map: "psz_city",
    current_mode: "containment",
    server_build: "0.1.0",
    player_count: 4,
    max_players: 16,
    password_protected: false,
    region: "europe",
    tags: ["community"],
    last_seen_at: new Date(),
  };
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("FROM community_servers")) {
        sourceQueries += 1;
        assert.match(sql, /is_listed = TRUE/);
        assert.match(sql, /revoked_at IS NULL/);
        assert.match(sql, /server_process_state = 'running'/);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.startsWith("INSERT INTO community_directory_snapshots")) {
        stored = JSON.parse(String(params[0]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("SELECT snapshot")) {
        return { rows: stored === undefined ? [] : [{ snapshot: stored }], rowCount: stored === undefined ? 0 : 1 };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" ||
          sql.startsWith("SAVEPOINT ") || sql.startsWith("RELEASE SAVEPOINT ") ||
          sql.startsWith("ROLLBACK TO SAVEPOINT ")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("pg_try_advisory_xact_lock")) {
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      throw new Error("Unexpected runtime directory SQL: " + sql);
    },
    async connect() {
      return {
        query: (sql: string, params?: unknown[]) => pool.query(sql, params),
        release() {},
      };
    },
  } as unknown as Pool;
  const runtime = await createPostgresApiRuntime({ ...config(), pool });
  const response = await runtime.application(new Request("https://api.example/v1/community-servers"));
  assert.equal(response.status, 200);
  const body = await response.json() as {
    schemaVersion: number; stale: boolean; servers: Array<{ serverId: string; address: string; gamePort: number; lastSeenAt: number }>;
  };
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.stale, false);
  assert.equal(body.servers.length, 1);
  assert.deepEqual(body.servers[0], {
    serverId: row.community_server_id,
    name: row.display_name,
    address: row.public_address,
    gamePort: row.game_port,
    queryPort: row.query_port,
    map: row.current_map,
    gameMode: row.current_mode,
    version: row.server_build,
    players: row.player_count,
    maxPlayers: row.max_players,
    passwordProtected: row.password_protected,
    region: row.region,
    tags: row.tags,
    lastSeenAt: body.servers[0]!.lastSeenAt,
  });
  assert.equal(sourceQueries, 1);
});

test("runtime fails closed when the initial PostgreSQL directory refresh is unavailable", async () => {
  const pool = {
    async query(sql: string) {
      if (sql.includes("FROM community_servers")) throw new Error("PostgreSQL unavailable");
      if (sql.startsWith("SELECT snapshot")) return { rows: [], rowCount: 0 };
      throw new Error("Unexpected runtime directory SQL: " + sql);
    },
  } as unknown as Pool;
  const runtime = await createPostgresApiRuntime({ ...config(), pool });
  const response = await runtime.application(new Request("https://api.example/v1/community-servers"));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "DIRECTORY_UNAVAILABLE" });
});
