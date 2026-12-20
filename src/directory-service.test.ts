import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PSServer, PSServerDirectoryResponse } from "./contracts.js";
import type { DirectoryQueryExecutor } from "./directory-query-executor.js";
import { createCommunityDirectoryHttpHandler } from "./directory-http-handler.js";
import { CommunityDirectoryService, DirectoryUnavailableError } from "./directory-service.js";
import { FileDirectorySnapshotStore, type DirectorySnapshotStore } from "./directory-snapshot-store.js";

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

class MemorySnapshotStore implements DirectorySnapshotStore {
  value: PSServerDirectoryResponse | null = null;
  loadCalls = 0;
  async load() { this.loadCalls += 1; return this.value ? structuredClone(this.value) : null; }
  async save(snapshot: PSServerDirectoryResponse) { this.value = structuredClone(snapshot); }
}

test("refresh persists a validated fresh snapshot", async () => {
  const store = new MemorySnapshotStore();
  const service = new CommunityDirectoryService({ fetchServers: async () => [server()] }, store, { now: () => 1000 });
  const snapshot = await service.refresh();
  assert.equal(snapshot.stale, false);
  assert.equal(snapshot.generatedAt, 1000);
  assert.equal(snapshot.servers.length, 1);
  assert.equal((await store.load())?.servers[0]?.serverId, server().serverId);
});

test("failed refresh retains the last-known-good snapshot and marks it stale", async () => {
  const store = new MemorySnapshotStore();
  const service = new CommunityDirectoryService({ fetchServers: async () => [server()] }, store, { now: () => 1000 });
  await service.refresh();
  const failing = new CommunityDirectoryService({ fetchServers: async () => { throw new Error("upstream down"); } }, store, { now: () => 2000 });
  const snapshot = await failing.refresh();
  assert.equal(snapshot.stale, true);
  assert.equal(snapshot.servers[0]?.serverId, server().serverId);
  assert.equal((await store.load())?.stale, true);
});

test("provider duplicate IDs are rejected without replacing the last good snapshot", async () => {
  const store = new MemorySnapshotStore();
  await store.save({ schemaVersion: 1, generatedAt: 1000, stale: false, truncated: false, servers: [server()] });
  const service = new CommunityDirectoryService({ fetchServers: async () => [server(), server({ name: "Duplicate" })] }, store);
  const snapshot = await service.refresh();
  assert.equal(snapshot.stale, true);
  assert.equal(snapshot.servers.length, 1);
});

test("refresh fails closed when there is no last-known-good snapshot", async () => {
  const service = new CommunityDirectoryService({ fetchServers: async () => { throw new Error("offline"); } }, new MemorySnapshotStore());
  await assert.rejects(service.refresh(), DirectoryUnavailableError);
});

test("snapshot is marked stale after the configured age", async () => {
  const store = new MemorySnapshotStore();
  await store.save({ schemaVersion: 1, generatedAt: 1000, stale: false, truncated: false, servers: [server()] });
  const service = new CommunityDirectoryService({ fetchServers: async () => [] }, store, { now: () => 4000, staleAfterSeconds: 2 });
  assert.equal((await service.getSnapshot()).stale, true);
});

test("HTTP handler filters and sorts the snapshot and sends no-store", async () => {
  const store = new MemorySnapshotStore();
  await store.save({
    schemaVersion: 1, generatedAt: 1000, stale: false, truncated: false,
    servers: [server({ serverId: "1", players: 2 }), server({ serverId: "2", players: 8 }), server({ serverId: "3", players: 0 })],
  });
  const service = new CommunityDirectoryService({ fetchServers: async () => [] }, store, { now: () => 1000 });
  const handler = createCommunityDirectoryHttpHandler({ service });
  const response = await handler(new Request("https://api.example.test/v1/community-servers?hideEmpty=true&sort=players_desc"));
  const body = await response.json() as PSServerDirectoryResponse;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(body.servers.map(item => item.serverId), ["2", "1"]);
});

test("HTTP handler rejects unknown and malformed query parameters", async () => {
  const service = new CommunityDirectoryService({ fetchServers: async () => [] }, new MemorySnapshotStore());
  const handler = createCommunityDirectoryHttpHandler({ service });
  const unknown = await handler(new Request("https://api.example.test/v1/community-servers?secret=x"));
  const malformed = await handler(new Request("https://api.example.test/v1/community-servers?hideEmpty=yes"));
  assert.equal(unknown.status, 400);
  assert.equal(malformed.status, 400);
});

test("HTTP handler is read-only and returns 503 without a snapshot", async () => {
  const service = new CommunityDirectoryService({ fetchServers: async () => [] }, new MemorySnapshotStore());
  const handler = createCommunityDirectoryHttpHandler({ service });
  const method = await handler(new Request("https://api.example.test/v1/community-servers", { method: "POST" }));
  const unavailable = await handler(new Request("https://api.example.test/v1/community-servers"));
  assert.equal(method.status, 405);
  assert.equal(unavailable.status, 503);
});

test("file snapshot store persists and validates snapshots atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "psz-directory-"));
  const path = join(directory, "directory.json");
  try {
    const store = new FileDirectorySnapshotStore(path);
    const expected: PSServerDirectoryResponse = {
      schemaVersion: 1, generatedAt: 1000, stale: false, truncated: false, servers: [server()],
    };
    await store.save(expected);
    assert.deepEqual(await store.load(), expected);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("refresh enforces the configured maximum before parsing the snapshot", async () => {
  const store = new MemorySnapshotStore();
  const service = new CommunityDirectoryService(
    { fetchServers: async () => [server({ serverId: "1" }), server({ serverId: "2" })] },
    store,
    { maxServers: 1 },
  );
  const snapshot = await service.refresh();
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.servers.length, 1);
});

test("concurrent refresh calls share one provider request", async () => {
  const store = new MemorySnapshotStore();
  let calls = 0;
  const service = new CommunityDirectoryService({
    fetchServers: async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return [server()];
    },
  }, store);
  const [first, second] = await Promise.all([service.refresh(), service.refresh()]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
});

test("HTTP handler rejects repeated query parameters", async () => {
  const store = new MemorySnapshotStore();
  await store.save({ schemaVersion: 1, generatedAt: 1000, stale: false, truncated: false, servers: [server()] });
  const service = new CommunityDirectoryService({ fetchServers: async () => [] }, store);
  const handler = createCommunityDirectoryHttpHandler({ service });
  const response = await handler(new Request("https://api.example.test/v1/community-servers?hideEmpty=true&hideEmpty=false"));
  assert.equal(response.status, 400);
});


test("refreshIfDue throttles repeated public reads without serving an overdue snapshot", async () => {
  const store = new MemorySnapshotStore();
  let now = 1_000;
  let calls = 0;
  const service = new CommunityDirectoryService({
    fetchServers: async () => {
      calls += 1;
      return [server()];
    },
  }, store, { now: () => now, refreshIntervalSeconds: 15, staleAfterSeconds: 60 });

  await service.refreshIfDue();
  assert.equal(calls, 1);
  now = 5_000;
  await service.refreshIfDue();
  assert.equal(calls, 1);
  now = 16_000;
  await service.refreshIfDue();
  assert.equal(calls, 2);
});


test("HTTP handler reuses the throttled refresh snapshot instead of loading it twice", async () => {
  const store = new MemorySnapshotStore();
  let now = 1_000;
  const service = new CommunityDirectoryService(
    { fetchServers: async () => [server()] },
    store,
    { now: () => now, refreshIntervalSeconds: 15 },
  );
  const handler = createCommunityDirectoryHttpHandler({ service, refreshBeforeRead: true });

  const initial = await handler(new Request("https://api.example.test/v1/community-servers"));
  assert.equal(initial.status, 200);

  now = 2_000;
  store.loadCalls = 0;
  const cachedInterval = await handler(new Request("https://api.example.test/v1/community-servers"));
  assert.equal(cachedInterval.status, 200);
  assert.equal(store.loadCalls, 1, "the handler should reuse the snapshot returned by refreshIfDue");
});

test("a replica lock miss does not inherit another replica's previous refresh failure", async () => {
  const store = new MemorySnapshotStore();
  const initial: PSServerDirectoryResponse = {
    schemaVersion: 1,
    generatedAt: 1_000,
    stale: false,
    truncated: false,
    servers: [server()],
  };
  await store.save(initial);

  let lockBusy = false;
  const executor = {} as DirectoryQueryExecutor;
  const refreshCoordinator = {
    async execute<T>(
      refresh: (executor: DirectoryQueryExecutor) => Promise<T>,
      fallback: (executor: DirectoryQueryExecutor, error: unknown) => Promise<T>,
      whenLocked: (executor: DirectoryQueryExecutor) => Promise<T>,
    ): Promise<T> {
      if (lockBusy) return whenLocked(executor);
      try { return await refresh(executor); }
      catch (error) { return fallback(executor, error); }
    },
  };

  const service = new CommunityDirectoryService(
    { fetchServers: async () => { throw new Error("provider temporarily unavailable"); } },
    store,
    { now: () => 1_000, refreshCoordinator },
  );

  const failedRefresh = await service.refresh();
  assert.equal(failedRefresh.stale, true);

  // Another API replica has since published a fresh shared snapshot.
  await store.save({ ...initial, generatedAt: 1_001, stale: false });
  lockBusy = true;

  const lockMiss = await service.refresh();
  assert.equal(lockMiss.stale, false);
  assert.equal(lockMiss.generatedAt, 1_001);
});
