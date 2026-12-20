import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PSServerDirectoryResponse } from "./contracts.js";
import { FileServerDirectoryStore } from "./file-store.js";

const snapshot: PSServerDirectoryResponse = {
  schemaVersion: 1,
  generatedAt: 1_900_000_000_000,
  stale: false,
  truncated: false,
  servers: [{
    serverId: "76561198000000001",
    name: "Alpha",
    address: "203.0.113.10",
    gamePort: 27015,
    queryPort: 27016,
    map: "psz_city",
    gameMode: "biohazard",
    version: "0.1.0",
    players: 4,
    maxPlayers: 16,
    passwordProtected: false,
    region: "europe",
    tags: [],
    lastSeenAt: 1_900_000_000_000,
  }],
};

async function withStore(
  run: (store: FileServerDirectoryStore, path: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "psz-directory-"));
  const path = join(directory, "nested", "snapshot.json");
  try {
    await run(new FileServerDirectoryStore(path), path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("missing snapshot returns null", async () => {
  await withStore(async (store) => {
    assert.equal(await store.getSnapshot(), null);
  });
});

test("saves and reloads a valid snapshot", async () => {
  await withStore(async (store, path) => {
    await store.saveSnapshot(snapshot);
    assert.deepEqual(await store.getSnapshot(), snapshot);
    const persisted = JSON.parse(await readFile(path, "utf8")) as PSServerDirectoryResponse;
    assert.equal(persisted.generatedAt, snapshot.generatedAt);
  });
});

test("markStale persists the stale flag without changing server data", async () => {
  await withStore(async (store) => {
    await store.saveSnapshot(snapshot);
    await store.markStale();
    const result = await store.getSnapshot();
    assert.equal(result?.stale, true);
    assert.deepEqual(result?.servers, snapshot.servers);
    assert.equal(result?.generatedAt, snapshot.generatedAt);
  });
});

test("markStale is a no-op when no snapshot exists", async () => {
  await withStore(async (store) => {
    await store.markStale();
    assert.equal(await store.getSnapshot(), null);
  });
});

test("corrupt JSON is never returned as a snapshot", async () => {
  await withStore(async (store, path) => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "{broken", "utf8");
    assert.equal(await store.getSnapshot(), null);
  });
});

test("structurally invalid snapshots are rejected on read", async () => {
  await withStore(async (store, path) => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify({ schemaVersion: 99 }), "utf8");
    assert.equal(await store.getSnapshot(), null);
  });
});

test("invalid snapshots are rejected before persistence", async () => {
  await withStore(async (store) => {
    await assert.rejects(
      store.saveSnapshot({ ...snapshot, servers: [{ ...snapshot.servers[0]!, gamePort: 0 }] }),
    );
    assert.equal(await store.getSnapshot(), null);
  });
});

test("concurrent writes leave one complete valid snapshot", async () => {
  await withStore(async (store) => {
    const later = { ...snapshot, generatedAt: snapshot.generatedAt + 1 };
    await Promise.all([store.saveSnapshot(snapshot), store.saveSnapshot(later)]);
    const result = await store.getSnapshot();
    assert.ok(result);
    assert.ok(
      result.generatedAt === snapshot.generatedAt ||
      result.generatedAt === later.generatedAt,
    );
    assert.equal(result.servers[0]?.serverId, snapshot.servers[0]?.serverId);
  });
});
