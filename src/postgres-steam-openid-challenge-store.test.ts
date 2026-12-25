import assert from "node:assert/strict";
import test from "node:test";
import { PostgresSteamOpenIdChallengeStore } from "./postgres-steam-openid-challenge-store.js";

const state = "A".repeat(43);

test("creates a short-lived challenge and stores only a SHA-256 state hash", async () => {
  let inserted: unknown[] | undefined;
  const store = new PostgresSteamOpenIdChallengeStore({
    async query(sql: string, params: unknown[] = []) {
      assert.match(sql, /INSERT INTO steam_openid_login_challenges/);
      inserted = params;
      return { rows: [{ expires_at: new Date("2026-01-01T00:05:00.000Z") }], rowCount: 1 };
    },
  } as never);
  const challenge = await store.create({
    state,
    returnTo: "https://api.example/v1/auth/steam/openid/callback",
    realm: "https://api.example/",
  });
  assert.equal(challenge.state, state);
  assert.equal(challenge.expiresAt, "2026-01-01T00:05:00.000Z");
  assert.equal(inserted?.[1], (await import("node:crypto")).createHash("sha256").update(state).digest("hex"));
  assert.notEqual(inserted?.[1], state);
});

test("rejects malformed state before querying PostgreSQL", async () => {
  const store = new PostgresSteamOpenIdChallengeStore({
    async query() { throw new Error("query must not run"); },
  } as never);
  await assert.rejects(() => store.create({
    state: "not-a-state",
    returnTo: "https://api.example/callback",
    realm: "https://api.example/",
  }), /Invalid Steam OpenID login challenge/);
  assert.equal(await store.findActive("invalid"), null);
  assert.equal(await store.consume("invalid"), false);
});

test("atomically consumes a challenge and records response nonces once", async () => {
  const statements: string[] = [];
  const store = new PostgresSteamOpenIdChallengeStore({
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("UPDATE steam_openid_login_challenges")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO steam_openid_response_nonces")) return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL");
    },
  } as never);
  assert.equal(await store.consume(state), true);
  assert.equal(await store.recordResponseNonce("2026-01-01T00:00:00Zunique", new Date("2026-01-01T00:05:00Z")), false);
  assert.match(statements[0] ?? "", /consumed_at IS NULL AND expires_at > clock_timestamp/);
  assert.match(statements[1] ?? "", /ON CONFLICT \(response_nonce\) DO NOTHING/);
});

test("rejects invalid nonce expiry", async () => {
  const store = new PostgresSteamOpenIdChallengeStore({
    async query() { throw new Error("query must not run"); },
  } as never);
  await assert.rejects(() => store.recordResponseNonce("nonce", new Date("invalid")), /Invalid Steam OpenID response nonce/);
});
