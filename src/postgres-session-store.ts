import type { Pool, PoolClient } from "pg";
import type { NewSession, SessionStore, StoredSession } from "./session-service.js";

/** PostgreSQL-backed opaque session store. Raw session tokens are never persisted. */
export class PostgresSessionStore implements SessionStore {
  constructor(private readonly pool: Pool) {}

  async create(session: NewSession): Promise<void> {
    const client = await this.pool.connect();
    let transactionOpen = true;
    let releaseError: Error | undefined;
    let commitError: unknown;
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO account_sessions (id, account_id, token_hash, created_at, expires_at, absolute_expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6)",
        [session.id, session.accountId, session.tokenHash, session.createdAt, session.expiresAt, session.absoluteExpiresAt],
      );
      await client.query(
        "INSERT INTO account_session_tokens (token_hash, session_id, issued_at) VALUES ($1, $2, $3)",
        [session.tokenHash, session.id, session.createdAt],
      );
      try {
        await client.query("COMMIT");
        transactionOpen = false;
        return;
      } catch (error) {
        // A lost COMMIT acknowledgement does not prove that PostgreSQL rolled back.
        // Discard this connection and resolve the result from a fresh connection.
        commitError = error;
        releaseError = error instanceof Error ? error : new Error("Session commit outcome is unknown.");
        transactionOpen = false;
      }
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
          transactionOpen = false;
        } catch (rollbackError) {
          // A connection with an uncertain transaction state must not return to the pool.
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("Session transaction rollback failed.");
        }
      }
      throw error;
    } finally {
      client.release(releaseError);
    }

    try {
      const outcome = await this.pool.query<{ created: boolean }>(
        "SELECT EXISTS (" +
        "SELECT 1 FROM account_sessions s " +
        "JOIN account_session_tokens t ON t.session_id = s.id AND t.token_hash = s.token_hash " +
        "WHERE s.id = $1 AND s.account_id = $2 AND s.token_hash = $3 " +
        "AND s.created_at = $4 AND s.expires_at = $5 AND s.absolute_expires_at = $6 " +
        "AND t.issued_at = $4 AND t.consumed_at IS NULL" +
        ") AS created",
        [session.id, session.accountId, session.tokenHash, session.createdAt,
          session.expiresAt, session.absoluteExpiresAt],
      );
      if (outcome.rows[0]?.created === true) return;
    } catch {
      // Preserve the original COMMIT error; the outcome could not be verified.
    }
    throw commitError;
  }

  async findActiveByTokenHash(tokenHash: string, now: Date): Promise<StoredSession | null> {
    const client = await this.pool.connect();
    let transactionOpen = true;
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");

      // Every session mutation locks account_sessions before account_session_tokens.
      // Resolve the immutable owner first, then acquire row locks in that same order.
      const owner = await client.query<{ session_id: string }>(
        "SELECT session_id FROM account_session_tokens WHERE token_hash = $1",
        [tokenHash],
      );
      const sessionId = owner.rows[0]?.session_id;
      if (!sessionId) {
        await client.query("COMMIT");
        transactionOpen = false;
        return null;
      }

      const sessionResult = await client.query<{
        id: string; account_id: string; token_hash: string; created_at: Date;
        expires_at: Date; absolute_expires_at: Date; revoked_at: Date | null;
      }>(
        "SELECT id, account_id, token_hash, created_at, expires_at, absolute_expires_at, revoked_at " +
        "FROM account_sessions WHERE id = $1 FOR UPDATE",
        [sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) {
        await client.query("COMMIT");
        transactionOpen = false;
        return null;
      }

      const tokenResult = await client.query<{ consumed_at: Date | null }>(
        "SELECT consumed_at FROM account_session_tokens " +
        "WHERE session_id = $1 AND token_hash = $2 FOR UPDATE",
        [sessionId, tokenHash],
      );
      const token = tokenResult.rows[0];
      if (!token || session.revoked_at || session.expires_at <= now || session.absolute_expires_at <= now) {
        await client.query("COMMIT");
        transactionOpen = false;
        return null;
      }
      if (token.consumed_at !== null) {
        await client.query(
          "UPDATE account_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1",
          [sessionId, now],
        );
        await client.query("COMMIT");
        transactionOpen = false;
        return null;
      }
      // A token is active only when it is also the session's current token.
      if (session.token_hash !== tokenHash) {
        await client.query("COMMIT");
        transactionOpen = false;
        return null;
      }
      await client.query("COMMIT");
      transactionOpen = false;
      return {
        id: session.id, accountId: session.account_id, tokenHash: session.token_hash,
        createdAt: session.created_at, expiresAt: session.expires_at,
        absoluteExpiresAt: session.absolute_expires_at, revokedAt: session.revoked_at,
      };
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
          transactionOpen = false;
        } catch (rollbackError) {
          // A connection with an uncertain transaction state must not return to the pool.
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("Session transaction rollback failed.");
        }
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async extend(input: { id: string; tokenHash: string; now: Date; expiresAt: Date }): Promise<boolean> {
    const result = await this.pool.query(
      // Concurrent requests can arrive out of order; an older renewal must not
      // shorten a newer expiry. The absolute lifetime remains the hard upper bound.
      "UPDATE account_sessions SET expires_at = GREATEST(expires_at, LEAST($4, absolute_expires_at)) " +
      "WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL " +
      "AND expires_at > $3 AND absolute_expires_at > $3 " +
      "AND EXISTS (SELECT 1 FROM account_session_tokens t WHERE t.session_id = $1 " +
      "AND t.token_hash = $2 AND t.consumed_at IS NULL)",
      [input.id, input.tokenHash, input.now, input.expiresAt],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async rotate(input: { id: string; oldTokenHash: string; newTokenHash: string; now: Date; expiresAt: Date }): Promise<boolean> {
    const client: PoolClient = await this.pool.connect();
    let transactionOpen = true;
    let releaseError: Error | undefined;
    let commitError: unknown;
    try {
      await client.query("BEGIN");
      // Lock the parent session first, matching findActiveByTokenHash().
      const lockedSession = await client.query(
        "SELECT id FROM account_sessions WHERE id = $1 AND token_hash = $2 " +
        "AND revoked_at IS NULL AND expires_at > $3 AND absolute_expires_at > $3 FOR UPDATE",
        [input.id, input.oldTokenHash, input.now],
      );
      if (lockedSession.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return false;
      }
      const lockedToken = await client.query(
        "SELECT token_hash FROM account_session_tokens " +
        "WHERE session_id = $1 AND token_hash = $2 AND consumed_at IS NULL FOR UPDATE",
        [input.id, input.oldTokenHash],
      );
      if (lockedToken.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return false;
      }

      // Retire the old digest first to satisfy the one-active-token-per-session index.
      // The replacement FK is deferred until commit, so its row can be inserted next.
      const retired = await client.query(
        "UPDATE account_session_tokens SET consumed_at = $3, replaced_by_hash = $4 " +
        "WHERE session_id = $1 AND token_hash = $2 AND consumed_at IS NULL",
        [input.id, input.oldTokenHash, input.now, input.newTokenHash],
      );
      if (retired.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return false;
      }
      await client.query(
        "INSERT INTO account_session_tokens (token_hash, session_id, issued_at) VALUES ($1, $2, $3)",
        [input.newTokenHash, input.id, input.now],
      );
      const updated = await client.query(
        "UPDATE account_sessions SET token_hash = $2, expires_at = GREATEST(expires_at, LEAST($4, absolute_expires_at)) " +
        "WHERE id = $1 AND token_hash = $3 AND revoked_at IS NULL",
        [input.id, input.newTokenHash, input.oldTokenHash, input.expiresAt],
      );
      if (updated.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return false;
      }
      try {
        await client.query("COMMIT");
        transactionOpen = false;
        return true;
      } catch (error) {
        // COMMIT may have reached PostgreSQL even when its acknowledgement was lost.
        // Discard this connection and resolve the outcome using a fresh pool connection.
        commitError = error;
        releaseError = error instanceof Error ? error : new Error("Session commit outcome is unknown.");
        transactionOpen = false;
      }
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
          transactionOpen = false;
        } catch (rollbackError) {
          // A connection with an uncertain transaction state must not return to the pool.
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("Session transaction rollback failed.");
        }
      }
      throw error;
    } finally {
      client.release(releaseError);
    }

    try {
      const outcome = await this.pool.query<{ committed: boolean }>(
        "SELECT EXISTS (" +
        "SELECT 1 FROM account_sessions s " +
        "JOIN account_session_tokens old_t ON old_t.session_id = s.id AND old_t.token_hash = $2 " +
        "JOIN account_session_tokens new_t ON new_t.session_id = s.id AND new_t.token_hash = $3 " +
        "WHERE s.id = $1 AND s.token_hash = $3 " +
        "AND old_t.consumed_at IS NOT NULL AND old_t.replaced_by_hash = $3 " +
        "AND new_t.consumed_at IS NULL" +
        ") AS committed",
        [input.id, input.oldTokenHash, input.newTokenHash],
      );
      if (outcome.rows[0]?.committed === true) return true;
    } catch {
      // Preserve the original COMMIT error; the outcome could not be verified.
    }
    throw commitError;
  }

  async revoke(input: { id: string; tokenHash: string; now: Date }): Promise<boolean> {
    // Revoke by session identity and token history, not only the current digest.
    // A concurrent rotation may replace the presented token after authentication
    // but before this UPDATE; logout must still revoke that same session.
    const result = await this.pool.query(
      "UPDATE account_sessions SET revoked_at = COALESCE(revoked_at, $3) WHERE id = $1 " +
      "AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM account_session_tokens t " +
      "WHERE t.session_id = $1 AND t.token_hash = $2)",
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
