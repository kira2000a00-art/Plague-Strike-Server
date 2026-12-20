import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { MobileIdentityProvider } from "./oidc-id-token-verifier.js";

export interface MobileAuthChallenge {
  challengeId: string;
  provider: MobileIdentityProvider;
  nonce: string;
  expiresAt: string;
}

/** Stores short-lived nonces and consumes them atomically after token verification. */
export class PostgresMobileAuthChallengeStore {
  constructor(private readonly pool: Pool) {}

  async create(provider: MobileIdentityProvider, nonce: string): Promise<MobileAuthChallenge> {
    if ((provider !== "apple" && provider !== "google") ||
        typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) {
      throw new TypeError("Invalid mobile authentication challenge.");
    }
    const challengeId = randomUUID();
    const result = await this.pool.query<{ expires_at: Date }>(
      "INSERT INTO mobile_auth_challenges (challenge_id, provider, nonce, expires_at) " +
      "VALUES ($1, $2, $3, clock_timestamp() + INTERVAL '5 minutes') RETURNING expires_at",
      [challengeId, provider, nonce],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Mobile authentication challenge was not created.");
    return { challengeId, provider, nonce, expiresAt: row.expires_at.toISOString() };
  }

  async findActive(input: { challengeId: string; provider: MobileIdentityProvider }): Promise<MobileAuthChallenge | null> {
    const result = await this.pool.query<{ nonce: string; expires_at: Date }>(
      "SELECT nonce, expires_at FROM mobile_auth_challenges " +
      "WHERE challenge_id = $1 AND provider = $2 AND consumed_at IS NULL AND expires_at > clock_timestamp()",
      [input.challengeId, input.provider],
    );
    const row = result.rows[0];
    return row ? {
      challengeId: input.challengeId,
      provider: input.provider,
      nonce: row.nonce,
      expiresAt: row.expires_at.toISOString(),
    } : null;
  }

  async consume(input: { challengeId: string; provider: MobileIdentityProvider; nonce: string }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE mobile_auth_challenges SET consumed_at = clock_timestamp() " +
      "WHERE challenge_id = $1 AND provider = $2 AND nonce = $3 " +
      "AND consumed_at IS NULL AND expires_at > clock_timestamp()",
      [input.challengeId, input.provider, input.nonce],
    );
    return result.rowCount === 1;
  }

  async cleanupExpired(retentionSeconds = 86_400): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < 300 || retentionSeconds > 31_536_000) {
      throw new TypeError("Mobile auth challenge retention must be from 300 seconds to one year.");
    }
    const result = await this.pool.query(
      "DELETE FROM mobile_auth_challenges WHERE expires_at < clock_timestamp() - make_interval(secs => $1::integer)",
      [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }
}
