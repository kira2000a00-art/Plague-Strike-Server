import type { Pool } from "pg";
import type { DirectoryQueryExecutor } from "./directory-query-executor.js";
import type { PSServer, PSServerDirectoryResponse } from "./contracts.js";
import { parsePSServer } from "./directory.js";
import type { CommunityDirectoryProvider } from "./directory-service.js";
import type { DirectorySnapshotStore } from "./directory-snapshot-store.js";

interface DirectoryRow {
  community_server_id: string;
  display_name: string;
  public_address: string;
  game_port: number;
  query_port: number | null;
  current_map: string | null;
  current_mode: string | null;
  server_build: string | null;
  player_count: number;
  max_players: number;
  password_protected: boolean;
  region: PSServer["region"];
  tags: string[];
  last_seen_at: Date | string;
}

function parseSnapshot(value: unknown): PSServerDirectoryResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Stored community directory snapshot is invalid.");
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || typeof record.generatedAt !== "number" ||
      !Number.isFinite(record.generatedAt) || record.generatedAt < 0 || typeof record.stale !== "boolean" ||
      typeof record.truncated !== "boolean" || !Array.isArray(record.servers)) {
    throw new TypeError("Stored community directory snapshot metadata is invalid.");
  }
  const servers = record.servers.map(parsePSServer);
  const ids = new Set(servers.map(server => server.serverId));
  if (ids.size !== servers.length) throw new TypeError("Stored community directory contains duplicate IDs.");
  return {
    schemaVersion: 1,
    generatedAt: record.generatedAt,
    stale: record.stale,
    truncated: record.truncated,
    servers,
  };
}

/** PostgreSQL-backed source of public community server records. */
export class PostgresCommunityDirectoryProvider implements CommunityDirectoryProvider {
  constructor(
    private readonly pool: Pool,
    private readonly staleAfterSeconds = 90,
    private readonly maxServers = 5000,
  ) {
    if (!Number.isSafeInteger(staleAfterSeconds) || staleAfterSeconds < 15 || staleAfterSeconds > 3600) {
      throw new TypeError("Community directory stale age must be from 15 to 3600 seconds.");
    }
    if (!Number.isSafeInteger(maxServers) || maxServers < 1 || maxServers > 50000) {
      throw new TypeError("Community directory maximum servers must be from 1 to 50000.");
    }
  }

  async fetchServers(executor: DirectoryQueryExecutor = this.pool): Promise<readonly unknown[]> {
    const result = await executor.query<DirectoryRow>(
      "SELECT community_server_id::text, display_name, public_address, game_port, query_port, " +
      "current_map, current_mode, server_build, player_count, max_players, password_protected, " +
      "region, tags, last_seen_at " +
      "FROM community_servers " +
      "WHERE is_listed = TRUE AND revoked_at IS NULL AND server_process_state = 'running' " +
      "AND last_seen_at >= clock_timestamp() - ($1::integer * INTERVAL '1 second') " +
      "AND public_address IS NOT NULL AND game_port IS NOT NULL AND max_players IS NOT NULL " +
      "AND player_count IS NOT NULL " +
      "ORDER BY player_count DESC, display_name ASC, community_server_id ASC " +
      "LIMIT $2::integer",
      [this.staleAfterSeconds, this.maxServers + 1],
    );
    return result.rows.map(row => ({
      serverId: row.community_server_id,
      name: row.display_name,
      address: row.public_address,
      gamePort: row.game_port,
      queryPort: row.query_port,
      map: row.current_map ?? "",
      gameMode: row.current_mode ?? "",
      version: row.server_build ?? "",
      players: row.player_count,
      maxPlayers: row.max_players,
      passwordProtected: row.password_protected,
      region: row.region,
      tags: row.tags,
      lastSeenAt: new Date(row.last_seen_at).getTime(),
    } satisfies PSServer));
  }
}

/** A single-row PostgreSQL snapshot store shared safely by API instances. */
export class PostgresCommunityDirectorySnapshotStore implements DirectorySnapshotStore {
  constructor(private readonly pool: Pool) {}

  async load(executor: DirectoryQueryExecutor = this.pool): Promise<PSServerDirectoryResponse | null> {
    const result = await executor.query<{ snapshot: unknown }>(
      "SELECT snapshot FROM community_directory_snapshots WHERE snapshot_id = 1",
    );
    const row = result.rows[0];
    return row ? parseSnapshot(row.snapshot) : null;
  }

  async save(snapshot: PSServerDirectoryResponse, executor: DirectoryQueryExecutor = this.pool): Promise<void> {
    const validated = parseSnapshot(snapshot);
    await executor.query(
      "INSERT INTO community_directory_snapshots (snapshot_id, snapshot, updated_at) " +
      "VALUES (1, $1::jsonb, clock_timestamp()) " +
      "ON CONFLICT (snapshot_id) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = EXCLUDED.updated_at " +
      "WHERE (community_directory_snapshots.snapshot->>'generatedAt')::numeric < " +
      "(EXCLUDED.snapshot->>'generatedAt')::numeric OR (" +
      "(community_directory_snapshots.snapshot->>'generatedAt')::numeric = " +
      "(EXCLUDED.snapshot->>'generatedAt')::numeric AND " +
      "(community_directory_snapshots.snapshot->>'stale')::boolean = TRUE AND " +
      "(EXCLUDED.snapshot->>'stale')::boolean = FALSE) OR (" +
      "(community_directory_snapshots.snapshot->>'generatedAt')::numeric = " +
      "(EXCLUDED.snapshot->>'generatedAt')::numeric AND " +
      "(community_directory_snapshots.snapshot->>'stale')::boolean = FALSE AND " +
      "(EXCLUDED.snapshot->>'stale')::boolean = TRUE AND " +
      "(community_directory_snapshots.snapshot - 'stale') = (EXCLUDED.snapshot - 'stale'))",
      [JSON.stringify(validated)],
    );
  }
}
