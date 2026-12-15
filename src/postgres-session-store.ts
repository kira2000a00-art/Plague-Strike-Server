import type { Pool } from "pg";
import type { NewSession, SessionStore, StoredSession } from "./session-service.js";

/** PostgreSQL-backed opaque session store. Raw session tokens are never persisted. */
export class PostgresSessionStore implements SessionStore {
  constructor(private readonly pool: Pool) {}

  async create(session: NewSession): Promise<void> {
    await this.pool.query(
      "INSERT INTO account_sessions (id, account_id, token_hash, created_at, expires_at, absolute_expires_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6)",
      [session.id, session.accountId, session.tokenHash, session.createdAt, session.expiresAt, session.absoluteExpiresAt],
    );
  }

  async findActiveByTokenHash(tokenHash: string, now: Date): Promise<StoredSession | null> {
    const result = await this.pool.query<{
      id: string; account_id: string; token_hash: string; created_at: Date;
      expires_at: Date; absolute_expires_at: Date; revoked_at: Date | null;
    }>(
      "SELECT id, account_id, token_hash, created_at, expires_at, absolute_expires_at, revoked_at " +
      "FROM account_sessions WHERE token_hash = $1 AND revoked_at IS NULL " +
      "AND expires_at > $2 AND absolute_expires_at > $2 LIMIT 1",
      [tokenHash, now],
    );
    const row = result.rows[0];
    return row ? {
      id: row.id, accountId: row.account_id, tokenHash: row.token_hash,
      createdAt: row.created_at, expiresAt: row.expires_at,
      absoluteExpiresAt: row.absolute_expires_at, revokedAt: row.revoked_at,
    } : null;
  }

  async extend(input: { id: string; tokenHash: string; now: Date; expiresAt: Date }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE account_sessions SET expires_at = LEAST($4, absolute_expires_at) " +
      "WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL " +
      "AND expires_at > $3 AND absolute_expires_at > $3",
      [input.id, input.tokenHash, input.now, input.expiresAt],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async revoke(input: { id: string; tokenHash: string; now: Date }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE account_sessions SET revoked_at = $3 WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL",
      [input.id, input.tokenHash, input.now],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async cleanupExpired(retentionSeconds = 2_592_000): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < 0 || retentionSeconds > 31_536_000) {
      throw new TypeError("Invalid session retention.");
    }
    const result = await this.pool.query(
      "DELETE FROM account_sessions WHERE GREATEST(expires_at, absolute_expires_at, COALESCE(revoked_at, expires_at)) " +
      "< clock_timestamp() - make_interval(secs => $1::integer)",
      [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }
}
