import assert from "node:assert/strict";
import test from "node:test";
import type { PSServerDirectoryResponse } from "./contracts.js";
import { createDirectoryHandler } from "./http-handler.js";

const snapshot: PSServerDirectoryResponse = {
  schemaVersion: 1,
  generatedAt: 1_800_000_000_000,
  stale: false,
  truncated: false,
  servers: [
    {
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
      lastSeenAt: 1_800_000_000_000,
    },
  ],
};

test("GET /v1/servers returns the snapshot", async () => {
  const handler = createDirectoryHandler({ getSnapshot: async () => snapshot });
  const response = await handler(new Request("https://directory.example/v1/servers"));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  const body = await response.json() as PSServerDirectoryResponse;
  assert.equal(body.servers.length, 1);
  assert.equal(body.servers[0]?.serverId, "76561198000000001");
});

test("GET /v1/servers applies query filters", async () => {
  const handler = createDirectoryHandler({ getSnapshot: async () => snapshot });
  const response = await handler(new Request(
    "https://directory.example/v1/servers?region=asia",
  ));

  const body = await response.json() as PSServerDirectoryResponse;
  assert.equal(body.servers.length, 0);
});

test("invalid query values return HTTP 400", async () => {
  const handler = createDirectoryHandler({ getSnapshot: async () => snapshot });
  const response = await handler(new Request(
    "https://directory.example/v1/servers?hideFull=yes",
  ));

  assert.equal(response.status, 400);
});

test("missing snapshot returns HTTP 503", async () => {
  const handler = createDirectoryHandler({ getSnapshot: async () => null });
  const response = await handler(new Request("https://directory.example/v1/servers"));

  assert.equal(response.status, 503);
});

test("status route reports an unavailable directory", async () => {
  const handler = createDirectoryHandler({ getSnapshot: async () => null });
  const response = await handler(new Request(
    "https://directory.example/v1/servers/status",
  ));

  assert.equal(response.status, 200);
  const body = await response.json() as { available: boolean; stale: boolean };
  assert.equal(body.available, false);
  assert.equal(body.stale, true);
});

test("non-GET requests are rejected", async () => {
  const handler = createDirectoryHandler({ getSnapshot: async () => snapshot });
  const response = await handler(new Request(
    "https://directory.example/v1/servers",
    { method: "POST" },
  ));

  assert.equal(response.status, 405);
});


test("storage read failures return HTTP 503 without exposing internals", async () => {
  const handler = createDirectoryHandler({
    getSnapshot: async () => {
      throw new Error("private filesystem path");
    },
  });
  const response = await handler(new Request("https://directory.example/v1/servers"));
  assert.equal(response.status, 503);
  const body = await response.json() as { error: string; message: string };
  assert.equal(body.error, "DIRECTORY_STORAGE_UNAVAILABLE");
  assert.equal(body.message.includes("private filesystem path"), false);
});

test("status route handles storage read failures without exposing internals", async () => {
  const handler = createDirectoryHandler({
    getSnapshot: async () => {
      throw new Error("private filesystem path");
    },
  });
  const response = await handler(new Request(
    "https://directory.example/v1/servers/status",
  ));
  assert.equal(response.status, 503);
  const body = await response.json() as { error: string };
  assert.equal(body.error, "DIRECTORY_STORAGE_UNAVAILABLE");
});
