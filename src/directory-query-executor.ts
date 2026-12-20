import type { PoolClient } from "pg";

/**
 * A query-capable PostgreSQL connection.
 *
 * Both Pool and PoolClient implement this contract. Refresh coordination can
 * therefore pin provider and snapshot operations to the same checked-out
 * connection without forcing file-backed stores to depend on PostgreSQL.
 */
export type DirectoryQueryExecutor = Pick<PoolClient, "query">;
