import assert from "node:assert/strict";
import test from "node:test";
import type { PSServer } from "./contracts.js";
import { filterAndSortServers, parsePSServer } from "./directory.js";

const server = (overrides: Partial<PSServer> = {}): PSServer => ({
  serverId: "76561198000000001",
  name: "Europe Alpha",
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
  tags: ["community"],
  lastSeenAt: 1_800_000_000_000,
  ...overrides,
});

test("parsePSServer accepts a valid normalized server", () => {
  assert.deepEqual(parsePSServer(server()), server());
});

test("parsePSServer rejects an invalid game port", () => {
  assert.throws(
    () => parsePSServer(server({ gamePort: 70000 })),
    /gamePort/,
  );
});

test("parsePSServer rejects player count greater than capacity", () => {
  assert.throws(
    () => parsePSServer(server({ players: 17 })),
    /player counts/,
  );
});

test("directory filters region, mode, empty and full servers", () => {
  const servers = [
    server({ serverId: "1", players: 4 }),
    server({ serverId: "2", region: "asia", players: 3 }),
    server({ serverId: "3", players: 0 }),
    server({ serverId: "4", players: 16 }),
  ];

  const result = filterAndSortServers(servers, {
    region: "europe",
    gameMode: "BIOHAZARD",
    hideEmpty: true,
    hideFull: true,
  });

  assert.deepEqual(result.map((item) => item.serverId), ["1"]);
});

test("directory sorts by player count descending by default", () => {
  const result = filterAndSortServers([
    server({ serverId: "1", players: 2 }),
    server({ serverId: "2", players: 9 }),
    server({ serverId: "3", players: 5 }),
  ]);

  assert.deepEqual(result.map((item) => item.players), [9, 5, 2]);
});

test("directory sorting uses server ID as a stable tie-breaker", () => {
  const first = server({ serverId: "server-b", name: "Same", players: 4 });
  const second = server({ serverId: "server-a", name: "Same", players: 4 });

  const forward = filterAndSortServers([first, second]);
  const reverse = filterAndSortServers([second, first]);

  assert.deepEqual(forward.map(item => item.serverId), ["server-a", "server-b"]);
  assert.deepEqual(reverse.map(item => item.serverId), ["server-a", "server-b"]);
});

test("directory rejects negative minimum free slots", () => {
  assert.throws(
    () => filterAndSortServers([], { minFreeSlots: -1 }),
    /minFreeSlots/,
  );
});
