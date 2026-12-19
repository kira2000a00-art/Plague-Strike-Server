import assert from "node:assert/strict";
import test from "node:test";
import type { PSServer, PSServerDirectoryResponse } from "./contracts.js";
import {
  createServerDirectoryRefresher,
  type RefreshableServerDirectoryStore,
} from "./refresh-service.js";

const server: PSServer = {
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
};

function createStore(
  initial: PSServerDirectoryResponse | null = null,
): RefreshableServerDirectoryStore & {
  snapshot: PSServerDirectoryResponse | null;
  saves: number;
  staleMarks: number;
} {
  return {
    snapshot: initial,
    saves: 0,
    staleMarks: 0,
    async getSnapshot() { return this.snapshot; },
    async saveSnapshot(snapshot) {
      this.saves += 1;
      this.snapshot = snapshot;
    },
    async markStale() {
      this.staleMarks += 1;
      if (this.snapshot) this.snapshot = { ...this.snapshot, stale: true };
    },
  };
}

test("successful refresh validates and saves a normalized snapshot", async () => {
  const store = createStore();
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({ fixture: true }),
    normalize: () => ({ servers: [server], truncated: true }),
    now: () => 1_900_000_000_000,
  });

  const result = await refresh();
  assert.deepEqual(result, {
    status: "updated",
    serverCount: 1,
    generatedAt: 1_900_000_000_000,
  });
  assert.equal(store.snapshot?.stale, false);
  assert.equal(store.snapshot?.truncated, true);
  assert.equal(store.snapshot?.servers[0]?.serverId, server.serverId);
  assert.equal(store.saves, 1);
});

test("upstream failure preserves the last known-good snapshot and marks it stale", async () => {
  const previous: PSServerDirectoryResponse = {
    schemaVersion: 1,
    generatedAt: 1_700_000_000_000,
    stale: false,
    truncated: false,
    servers: [server],
  };
  const store = createStore(previous);
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => { throw new Error("network down"); },
    normalize: () => ({ servers: [] }),
  });

  assert.deepEqual(await refresh(), { status: "failed", reason: "upstream" });
  assert.equal(store.snapshot?.generatedAt, previous.generatedAt);
  assert.equal(store.snapshot?.servers.length, 1);
  assert.equal(store.snapshot?.stale, true);
  assert.equal(store.saves, 0);
});

test("invalid normalized records do not replace the previous snapshot", async () => {
  const previous: PSServerDirectoryResponse = {
    schemaVersion: 1,
    generatedAt: 1_700_000_000_000,
    stale: false,
    truncated: false,
    servers: [server],
  };
  const store = createStore(previous);
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({}),
    normalize: () => ({ servers: [{ ...server, gamePort: 0 } as PSServer] }),
  });

  assert.deepEqual(await refresh(), {
    status: "failed",
    reason: "invalid_payload",
  });
  assert.equal(store.snapshot?.generatedAt, previous.generatedAt);
  assert.equal(store.snapshot?.stale, true);
  assert.equal(store.saves, 0);
});

test("duplicate Steam IDs invalidate the complete refresh", async () => {
  const store = createStore();
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({}),
    normalize: () => ({ servers: [server, { ...server, name: "Duplicate" }] }),
  });

  assert.deepEqual(await refresh(), {
    status: "failed",
    reason: "invalid_payload",
  });
  assert.equal(store.snapshot, null);
  assert.equal(store.saves, 0);
});

test("an explicitly normalized empty list is a valid snapshot", async () => {
  const store = createStore();
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({ verifiedEmpty: true }),
    normalize: () => ({ servers: [], allowEmpty: true }),
    now: () => 1_900_000_000_000,
  });

  assert.deepEqual(await refresh(), {
    status: "updated",
    serverCount: 0,
    generatedAt: 1_900_000_000_000,
  });
  assert.equal(store.snapshot?.servers.length, 0);
});


test("an unconfirmed empty result cannot erase the last known-good snapshot", async () => {
  const previous: PSServerDirectoryResponse = {
    schemaVersion: 1,
    generatedAt: 1_700_000_000_000,
    stale: false,
    truncated: false,
    servers: [server],
  };
  const store = createStore(previous);
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({}),
    normalize: () => ({ servers: [] }),
  });

  assert.deepEqual(await refresh(), {
    status: "failed",
    reason: "invalid_payload",
  });
  assert.equal(store.snapshot?.generatedAt, previous.generatedAt);
  assert.equal(store.snapshot?.servers.length, 1);
  assert.equal(store.snapshot?.stale, true);
  assert.equal(store.saves, 0);
});

test("concurrent refresh calls do not overlap", async () => {
  const store = createStore();
  let releaseFetch!: (value: unknown) => void;
  const fetchPayload = () => new Promise<unknown>((resolve) => {
    releaseFetch = resolve;
  });
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload,
    normalize: () => ({ servers: [server] }),
    now: () => 1_900_000_000_000,
  });

  const first = refresh();
  await Promise.resolve();
  assert.deepEqual(await refresh(), { status: "already_running" });
  releaseFetch({});
  assert.equal((await first).status, "updated");
  assert.equal(store.saves, 1);
});

test("invalid clock output prevents saving a snapshot", async () => {
  const store = createStore();
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({}),
    normalize: () => ({ servers: [server] }),
    now: () => Number.NaN,
  });

  assert.deepEqual(await refresh(), {
    status: "failed",
    reason: "invalid_payload",
  });
  assert.equal(store.snapshot, null);
  assert.equal(store.saves, 0);
});

test("storage failure is reported without exposing the underlying error", async () => {
  const store = createStore();
  store.saveSnapshot = async () => { throw new Error("storage unavailable"); };
  const refresh = createServerDirectoryRefresher({
    store,
    fetchPayload: async () => ({}),
    normalize: () => ({ servers: [server] }),
  });

  assert.deepEqual(await refresh(), { status: "failed", reason: "storage" });
  assert.equal(store.staleMarks, 1);
});
