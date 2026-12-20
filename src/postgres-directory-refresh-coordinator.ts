import type { Pool, PoolClient } from "pg";
import type { DirectoryQueryExecutor } from "./directory-query-executor.js";

export interface DirectoryRefreshCoordinator {
  execute<T>(
    refresh: (executor: DirectoryQueryExecutor) => Promise<T>,
    fallback: (executor: DirectoryQueryExecutor, error: unknown) => Promise<T>,
    whenLocked: (executor: DirectoryQueryExecutor) => Promise<T>,
  ): Promise<T>;
}

/**
 * Serializes directory refreshes across API replicas sharing this PostgreSQL
 * database. The transaction-scoped advisory lock is held on the same client
 * used by provider and snapshot operations.
 */
export class PostgresDirectoryRefreshCoordinator implements DirectoryRefreshCoordinator {
  constructor(private readonly pool: Pool) {}

  async execute<T>(
    refresh: (executor: DirectoryQueryExecutor) => Promise<T>,
    fallback: (executor: DirectoryQueryExecutor, error: unknown) => Promise<T>,
    whenLocked: (executor: DirectoryQueryExecutor) => Promise<T>,
  ): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    let transactionStarted = false;
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      transactionStarted = true;

      const lock = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS locked",
        [1347633996, 1],
      );
      if (lock.rows[0]?.locked !== true) {
        const result = await whenLocked(client);
        await client.query("COMMIT");
        transactionStarted = false;
        return result;
      }

      await client.query("SAVEPOINT community_directory_refresh");
      let result: T;
      try {
        result = await refresh(client);
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT community_directory_refresh");
        result = await fallback(client, error);
      }
      await client.query("RELEASE SAVEPOINT community_directory_refresh");
      await client.query("COMMIT");
      transactionStarted = false;
      return result;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL directory refresh rollback failed.");
        }
      }
      throw error;
    } finally {
      // Passing an error destroys an unusable client instead of returning it
      // to the pool with an open or otherwise uncertain transaction.
      client.release(releaseError);
    }
  }
}
