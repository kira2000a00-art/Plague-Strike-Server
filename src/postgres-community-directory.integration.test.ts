import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import type { PSServerDirectoryResponse } from "./contracts.js";
import { PostgresCommunityDirectorySnapshotStore } from "./postgres-community-directory.js";

const databaseUrl = process.env.DATABASE_URL;

function snapshot(generatedAt: number, name: string): PSServerDirectoryResponse {
  return {
    schemaVersion: 1,
    generatedAt,
    stale: false,
    truncated: false,
    servers: [{
      serverId: "directory-integration-server",
      name,
      address: "game.example.org",
      gamePort: 27015,
      queryPort: 27016,
      map: "psz_city",
      gameMode: "containment",
      version: "0.1.0",
      players: 4,
      maxPlayers: 16,
      passwordProtected: false,
      region: "europe",
      tags: ["community"],
      lastSeenAt: generatedAt,
    }],
  };
}

test(
  "PostgreSQL snapshot store persists stale state without overwriting newer or changed snapshots",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_directory_snapshot_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      const store = new PostgresCommunityDirectorySnapshotStore(pool);
      const initial = snapshot(1_800_000_000_000, "Initial snapshot");
      await store.save(initial);

      await store.save({ ...initial, stale: true });
      assert.deepEqual(await store.load(), { ...initial, stale: true });

      const newer = snapshot(1_800_000_001_000, "Newer snapshot");
      await store.save(newer);
      await store.save({ ...initial, stale: true });
      assert.deepEqual(await store.load(), newer, "an older stale write must not replace a newer snapshot");

      const changedAtSameTime = {
        ...newer,
        stale: true,
        servers: [{ ...newer.servers[0]!, name: "Different snapshot with same timestamp" }],
      };
      await store.save(changedAtSameTime);
      assert.deepEqual(
        await store.load(),
        newer,
        "a stale write must not mark different content stale merely because timestamps match",
      );

      // Use independent store instances and a row lock to deterministically queue
      // a newer write before an older stale write, as happens across API replicas.
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT snapshot_id FROM community_directory_snapshots WHERE snapshot_id = 1 FOR UPDATE",
        );
        const newerConcurrent = snapshot(1_800_000_002_000, "Concurrent newer snapshot");
        const newerStore = new PostgresCommunityDirectorySnapshotStore(pool);
        const olderStore = new PostgresCommunityDirectorySnapshotStore(pool);
        const waitForLock = async (queryFragment: string, expectedWaiters: number) => {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const waiting = await admin.query<{ waiters: number }>(
              "SELECT count(*)::integer AS waiters FROM pg_stat_activity " +
              "WHERE wait_event_type = 'Lock' AND query LIKE $1",
              [queryFragment],
            );
            if ((waiting.rows[0]?.waiters ?? 0) >= expectedWaiters) return;
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          throw new Error("Timed out waiting for concurrent snapshot write lock.");
        };
        const newerWrite = newerStore.save(newerConcurrent);
        await waitForLock("%INSERT INTO community_directory_snapshots%", 1);
        const olderWrite = olderStore.save({ ...newer, stale: true });
        await waitForLock("%INSERT INTO community_directory_snapshots%", 2);
        await blocker.query("COMMIT");
        await Promise.all([newerWrite, olderWrite]);
        assert.deepEqual(
          await store.load(),
          newerConcurrent,
          "an older concurrent stale write must not replace a newer committed snapshot",
        );
      } finally {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
      }
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);

import { CommunityDirectoryService } from "./directory-service.js";
import { PostgresDirectoryRefreshCoordinator } from "./postgres-directory-refresh-coordinator.js";

test(
  "independent directory services share one PostgreSQL refresh across replicas",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_directory_refresh_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "055_community_agent_control_plane.sql",
        "056_community_agent_fencing_and_rate_limits.sql",
        "057_community_server_public_listing.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      const snapshots = new PostgresCommunityDirectorySnapshotStore(pool);
      const previous = snapshot(1_800_000_000_000, "Previously published snapshot");
      await snapshots.save(previous);

      let releaseProvider!: () => void;
      let providerStarted!: () => void;
      const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
      const started = new Promise<void>(resolve => { providerStarted = resolve; });
      let providerCalls = 0;
      const provider = {
        async fetchServers() {
          providerCalls += 1;
          providerStarted();
          await providerGate;
          return [{
            serverId: "directory-integration-server",
            name: "Refreshed snapshot",
            address: "game.example.org",
            gamePort: 27015,
            queryPort: 27016,
            map: "psz_city",
            gameMode: "containment",
            version: "0.1.0",
            players: 5,
            maxPlayers: 16,
            passwordProtected: false,
            region: "europe",
            tags: ["community"],
            lastSeenAt: 1_800_000_100_000,
          }];
        },
      };
      const now = () => 1_800_000_100_000;
      const first = new CommunityDirectoryService(
        provider,
        new PostgresCommunityDirectorySnapshotStore(pool),
        { now, refreshCoordinator: new PostgresDirectoryRefreshCoordinator(pool) },
      );
      const second = new CommunityDirectoryService(
        provider,
        new PostgresCommunityDirectorySnapshotStore(pool),
        { now, refreshCoordinator: new PostgresDirectoryRefreshCoordinator(pool) },
      );

      const firstRefresh = first.refresh();
      await started;
      const secondResult = await second.refresh();
      assert.equal(providerCalls, 1, "the replica that loses the advisory lock must not query the provider");
      assert.deepEqual(
        secondResult,
        previous,
        "the waiting replica must serve the existing snapshot without opening another refresh",
      );

      releaseProvider();
      const firstResult = await firstRefresh;
      assert.equal(firstResult.stale, false);
      assert.equal(firstResult.servers[0]?.name, "Refreshed snapshot");
      assert.equal(providerCalls, 1);
      assert.deepEqual(await snapshots.load(), firstResult);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
