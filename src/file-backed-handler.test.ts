import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PSServerDirectoryResponse } from "./contracts.js";
import { FileServerDirectoryStore } from "./file-store.js";
import { createFileBackedDirectoryHandler } from "./file-backed-handler.js";

const snapshot: PSServerDirectoryResponse = {
  schemaVersion: 1,
  generatedAt: 1_900_000_000_000,
  stale: false,
  truncated: false,
  servers: [{
    steamId: "76561198000000001",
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

test("file-backed HTTP handler serves a persisted directory snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "psz-http-"));
  const path = join(directory, "state", "servers.json");
  try {
    await new FileServerDirectoryStore(path).saveSnapshot(snapshot);
    const handler = createFileBackedDirectoryHandler(path);
    const response = await handler(new Request("https://directory.example/v1/servers"));
    assert.equal(response.status, 200);
    const body = await response.json() as PSServerDirectoryResponse;
    assert.equal(body.servers[0]?.name, "Alpha");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
