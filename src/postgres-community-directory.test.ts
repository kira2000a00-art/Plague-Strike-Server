import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { DirectoryQueryExecutor } from "./directory-query-executor.js";
import {
  PostgresCommunityDirectoryProvider,
  PostgresCommunityDirectorySnapshotStore,
} from "./postgres-community-directory.js";
import type { PSServerDirectoryResponse } from "./contracts.js";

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
  region: "europe" as const,
  tags: ["community", "vanilla"],
  last_seen_at: new Date("2026-12-19T12:00:00.000Z"),
};

test("PostgreSQL provider exposes only the eligible public listing query and maps rows", async () => {
  let sql = "";
  let params: unknown[] = [];
  const pool = {
    async query(query: string, values: unknown[] = []) {
      sql = query;
      params = values;
      return { rows: [row], rowCount: 1 };
    },
  } as unknown as Pool;
  const provider = new PostgresCommunityDirectoryProvider(pool, 75, 1);
  const servers = await provider.fetchServers();
  assert.match(sql, /is_listed = TRUE/);
  assert.match(sql, /revoked_at IS NULL/);
  assert.match(sql, /server_process_state = 'running'/);
  assert.match(sql, /last_seen_at >= clock_timestamp\(\)/);
  assert.match(sql, /LIMIT \$2::integer/);
  assert.deepEqual(params, [75, 2]);
  assert.deepEqual(servers, [{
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
    lastSeenAt: row.last_seen_at.getTime(),
  }]);
});

test("PostgreSQL snapshot store round-trips and validates the shared snapshot", async () => {
  let stored: unknown;
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith("SELECT snapshot")) {
        return { rows: stored === undefined ? [] : [{ snapshot: stored }], rowCount: stored === undefined ? 0 : 1 };
      }
      if (sql.startsWith("INSERT INTO community_directory_snapshots")) {
        assert.match(sql, /generatedAt/);
        assert.match(sql, /snapshot->>'stale'.*TRUE/);
        assert.match(sql, /EXCLUDED\.snapshot->>'stale'.*FALSE/);
        assert.match(sql, /snapshot->>'stale'\)::boolean = FALSE AND/);
        assert.match(sql, /EXCLUDED\.snapshot->>'stale'\)::boolean = TRUE AND/);
        assert.match(sql, /\(community_directory_snapshots\.snapshot - 'stale'\) = \(EXCLUDED\.snapshot - 'stale'\)/);
        stored = JSON.parse(String(params[0]));
        return { rows: [], rowCount: 1 };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
  } as unknown as Pool;
  const snapshots = new PostgresCommunityDirectorySnapshotStore(pool);
  const expected: PSServerDirectoryResponse = {
    schemaVersion: 1,
    generatedAt: 1797681600000,
    stale: false,
    truncated: false,
    servers: [{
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
      lastSeenAt: row.last_seen_at.getTime(),
    }],
  };
  assert.equal(await snapshots.load(), null);
  await snapshots.save(expected);
  assert.deepEqual(await snapshots.load(), expected);
});

test("PostgreSQL snapshot store rejects malformed or duplicate server records", async () => {
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith("INSERT INTO community_directory_snapshots")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("SELECT snapshot")) {
        return { rows: [{ snapshot: JSON.parse(String(params[0] ?? "{}")) }], rowCount: 1 };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
  } as unknown as Pool;
  const snapshots = new PostgresCommunityDirectorySnapshotStore(pool);
  await assert.rejects(
    snapshots.save({ schemaVersion: 1, generatedAt: 1, stale: false, truncated: false, servers: [{} as never] }),
    TypeError,
  );
});


test("PostgreSQL directory components use the supplied pinned executor", async () => {
  const calls: string[] = [];
  const executor = {
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes("FROM community_servers")) return { rows: [row], rowCount: 1 };
      if (sql.startsWith("SELECT snapshot")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("INSERT INTO community_directory_snapshots")) return { rows: [], rowCount: 1 };
      throw new Error("Unexpected pinned-executor SQL: " + sql);
    },
  } as unknown as DirectoryQueryExecutor;
  const pool = {
    async query() { throw new Error("The fallback pool must not be used when an executor is supplied."); },
  } as unknown as Pool;
  const provider = new PostgresCommunityDirectoryProvider(pool);
  const snapshots = new PostgresCommunityDirectorySnapshotStore(pool);
  assert.equal((await provider.fetchServers(executor)).length, 1);
  assert.equal(await snapshots.load(executor), null);
  await snapshots.save({
    schemaVersion: 1,
    generatedAt: 1797681600000,
    stale: false,
    truncated: false,
    servers: [],
  }, executor);
  assert.equal(calls.length, 3);
  assert.match(calls[0]!, /FROM community_servers/);
  assert.match(calls[1]!, /SELECT snapshot/);
  assert.match(calls[2]!, /INSERT INTO community_directory_snapshots/);
});

test("PostgreSQL snapshot store rejects negative generated timestamps", async () => {
  const pool = {
    async query(sql: string) {
      if (sql.startsWith("SELECT snapshot")) {
        return {
          rows: [{
            snapshot: {
              schemaVersion: 1,
              generatedAt: -1,
              stale: false,
              truncated: false,
              servers: [],
            },
          }],
          rowCount: 1,
        };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
  } as unknown as Pool;
  const snapshots = new PostgresCommunityDirectorySnapshotStore(pool);
  await assert.rejects(snapshots.load(), /metadata is invalid/);
});
