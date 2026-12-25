import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface SteamOpenIdLoginChallenge {
  challengeId: string;
  state: string;
  returnTo: string;
  realm: string;
  expiresAt: string;
}

const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function hashState(state: string): string {
  return createHash("sha256").update(state, "utf8").digest("hex");
}

/** Persists short-lived Steam OpenID browser state and globally unique response nonces. */
export class PostgresSteamOpenIdChallengeStore {
  constructor(private readonly pool: Pool) {}

  async create(input: { state: string; returnTo: string; realm: string }): Promise<SteamOpenIdLoginChallenge> {
    if (typeof input.state !== "string" || !STATE_PATTERN.test(input.state) ||
        typeof input.returnTo !== "string" || input.returnTo.length < 1 || input.returnTo.length > 2048 ||
        typeof input.realm !== "string" || input.realm.length < 1 || input.realm.length > 512) {
      throw new TypeError("Invalid Steam OpenID login challenge.");
    }
    const challengeId = randomUUID();
    const result = await this.pool.query<{ expires_at: Date }>(
      "INSERT INTO steam_openid_login_challenges " +
      "(challenge_id, state_hash, return_to, realm, expires_at) " +
      "VALUES ($1, $2, $3, $4, clock_timestamp() + INTERVAL '5 minutes') RETURNING expires_at",
      [challengeId, hashState(input.state), input.returnTo, input.realm],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Steam OpenID login challenge was not created.");
    return {
      challengeId,
      state: input.state,
      returnTo: input.returnTo,
      realm: input.realm,
      expiresAt: row.expires_at.toISOString(),
    };
  }

  async findActive(state: string): Promise<{
    challengeId: string; returnTo: string; realm: string; expiresAt: string;
  } | null> {
    if (typeof state !== "string" || !STATE_PATTERN.test(state)) return null;
    const result = await this.pool.query<{
      challenge_id: string; return_to: string; realm: string; expires_at: Date;
    }>(
      "SELECT challenge_id, return_to, realm, expires_at FROM steam_openid_login_challenges " +
      "WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp()",
      [hashState(state)],
    );
    const row = result.rows[0];
    return row ? {
      challengeId: row.challenge_id,
      returnTo: row.return_to,
      realm: row.realm,
      expiresAt: row.expires_at.toISOString(),
    } : null;
  }

  /** Atomically consumes a challenge; concurrent callbacks cannot both succeed. */
  async consume(state: string): Promise<boolean> {
    if (typeof state !== "string" || !STATE_PATTERN.test(state)) return false;
    const result = await this.pool.query(
      "UPDATE steam_openid_login_challenges SET consumed_at = clock_timestamp() " +
      "WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp()",
      [hashState(state)],
    );
    return result.rowCount === 1;
  }

  /** Stores a provider response_nonce once across all API instances. */
  async recordResponseNonce(responseNonce: string, expiresAt: Date): Promise<boolean> {
    if (typeof responseNonce !== "string" || responseNonce.length < 1 || responseNonce.length > 255 ||
        !(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) {
      throw new TypeError("Invalid Steam OpenID response nonce.");
    }
    const result = await this.pool.query(
      "INSERT INTO steam_openid_response_nonces (response_nonce, expires_at) " +
      "VALUES ($1, $2) ON CONFLICT (response_nonce) DO NOTHING",
      [responseNonce, expiresAt],
    );
    return result.rowCount === 1;
  }

  async cleanupExpired(): Promise<{ challenges: number; responseNonces: number }> {
    const challenges = await this.pool.query(
      "DELETE FROM steam_openid_login_challenges WHERE expires_at < clock_timestamp() - INTERVAL '1 day'",
    );
    const nonces = await this.pool.query(
      "DELETE FROM steam_openid_response_nonces WHERE expires_at < clock_timestamp()",
    );
    return {
      challenges: challenges.rowCount ?? 0,
      responseNonces: nonces.rowCount ?? 0,
    };
  }
}
