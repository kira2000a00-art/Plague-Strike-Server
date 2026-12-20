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
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
