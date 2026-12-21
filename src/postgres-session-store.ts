import type { Pool, PoolClient } from "pg";
import type { NewSession, SessionStore, StoredSession } from "./session-service.js";

/** PostgreSQL-backed opaque session store. Raw session tokens are never persisted. */
interface TransactionReleaseState {
  discardError?: Error;
}

async function rollbackPreservingError(
  client: PoolClient,
  operationError: unknown,
  releaseState: TransactionReleaseState,
): Promise<never> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    const discardError = rollbackError instanceof Error
      ? rollbackError
      : new Error("PostgreSQL transaction rollback failed.", { cause: rollbackError });
    releaseState.discardError = discardError;
    throw new AggregateError(
      [operationError, rollbackError],
      "PostgreSQL operation failed and its transaction rollback also failed; the connection will be discarded.",
      { cause: operationError },
    );
  }
  throw operationError;
}

async function rollbackForResult(
  client: PoolClient,
  releaseState: TransactionReleaseState,
): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    releaseState.discardError = rollbackError instanceof Error
      ? rollbackError
      : new Error("PostgreSQL transaction rollback failed.", { cause: rollbackError });
    throw rollbackError;
  }
}

export class PostgresSessionStore implements SessionStore {
  constructor(private readonly pool: Pool) {}

  async create(session: NewSession): Promise<void> {
    const client = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      await client.query(
        "INSERT INTO account_sessions (id, account_id, token_hash, created_at, expires_at, absolute_expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6)",
        [session.id, session.accountId, session.tokenHash, session.createdAt, session.expiresAt, session.absoluteExpiresAt],
      );
      await client.query(
        "INSERT INTO account_session_tokens (token_hash, session_id, issued_at) VALUES ($1, $2, $3)",
        [session.tokenHash, session.id, session.createdAt],
      );
      await client.query("COMMIT");
      open = false;
    } catch (error) {
      if (open) {
        open = false;
        await rollbackPreservingError(client, error, releaseState);
      }
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }

  async findActiveByTokenHash(tokenHash: string, now: Date): Promise<StoredSession | null> {
    const client = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const result = await client.query<{
        id: string; account_id: string; token_hash: string; created_at: Date;
        expires_at: Date; absolute_expires_at: Date; revoked_at: Date | null;
        consumed_at: Date | null;
      }>(
        "SELECT s.id, s.account_id, s.token_hash, s.created_at, s.expires_at, " +
        "s.absolute_expires_at, s.revoked_at, t.consumed_at " +
        "FROM account_session_tokens t JOIN account_sessions s ON s.id = t.session_id " +
        "WHERE t.token_hash = $1 FOR UPDATE OF t, s",
        [tokenHash],
      );
      const row = result.rows[0];
      if (!row || row.revoked_at || row.expires_at <= now || row.absolute_expires_at <= now) {
        await client.query("COMMIT");
        open = false;
        return null;
      }
      if (row.consumed_at !== null) {
        await client.query(
          "UPDATE account_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1",
          [row.id, now],
        );
        await client.query("COMMIT");
        open = false;
        return null;
      }
      await client.query("COMMIT");
      open = false;
      return {
        id: row.id, accountId: row.account_id, tokenHash: row.token_hash,
        createdAt: row.created_at, expiresAt: row.expires_at,
        absoluteExpiresAt: row.absolute_expires_at, revokedAt: row.revoked_at,
      };
    } catch (error) {
      if (open) {
        open = false;
        await rollbackPreservingError(client, error, releaseState);
      }
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }

  async extend(input: { id: string; tokenHash: string; now: Date; expiresAt: Date }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE account_sessions SET expires_at = LEAST($4, absolute_expires_at) " +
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
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const locked = await client.query(
        "SELECT s.id FROM account_sessions s JOIN account_session_tokens t " +
        "ON t.session_id = s.id AND t.token_hash = s.token_hash " +
        "WHERE s.id = $1 AND s.token_hash = $2 AND t.consumed_at IS NULL " +
        "AND s.revoked_at IS NULL AND s.expires_at > $3 AND s.absolute_expires_at > $3 " +
        "FOR UPDATE OF s, t",
        [input.id, input.oldTokenHash, input.now],
      );
      if (locked.rowCount !== 1) {
        await rollbackForResult(client, releaseState);
        open = false;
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
        await rollbackForResult(client, releaseState);
        open = false;
        return false;
      }
      await client.query(
        "INSERT INTO account_session_tokens (token_hash, session_id, issued_at) VALUES ($1, $2, $3)",
        [input.newTokenHash, input.id, input.now],
      );
      const updated = await client.query(
        "UPDATE account_sessions SET token_hash = $2, expires_at = LEAST($4, absolute_expires_at) " +
        "WHERE id = $1 AND token_hash = $3 AND revoked_at IS NULL",
        [input.id, input.newTokenHash, input.oldTokenHash, input.expiresAt],
      );
      if (updated.rowCount !== 1) {
        await rollbackForResult(client, releaseState);
        open = false;
        return false;
      }
      await client.query("COMMIT");
      open = false;
      return true;
    } catch (error) {
      if (open && !releaseState.discardError) {
        open = false;
        await rollbackPreservingError(client, error, releaseState);
      }
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }

  async revoke(input: { id: string; tokenHash: string; now: Date }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE account_sessions SET revoked_at = $3 WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL " +
      "AND EXISTS (SELECT 1 FROM account_session_tokens t WHERE t.session_id = $1 " +
      "AND t.token_hash = $2 AND t.consumed_at IS NULL)",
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
