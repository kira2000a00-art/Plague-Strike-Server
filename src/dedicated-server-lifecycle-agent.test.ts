import assert from "node:assert/strict";
import test from "node:test";
import {
  createDedicatedServerLifecycleAgent,
  type DedicatedServerLifecycleAgentConfig,
} from "./dedicated-server-lifecycle-agent.js";

const heartbeatToken = "pszsrv_" + "A".repeat(43);
const processCredential = "pszproc_" + "B".repeat(43);
const matchId = "10000000-0000-4000-8000-000000000001";

function response(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function baseConfig(overrides: Partial<DedicatedServerLifecycleAgentConfig> = {}) {
  return {
    apiOrigin: "https://api.example",
    heartbeatToken,
    processCredential,
    processGeneration: 1,
    heartbeatIntervalMs: 1_000,
    requestTimeoutMs: 500,
    maxControlPlaneSilenceMs: 2_000,
    getSnapshot: () => ({ status: "ready" as const, currentPlayers: 0 }),
    ...overrides,
  };
}

test("agent sends authenticated heartbeats, starts/renews/completes a match with monotonic per-match sequence", async () => {
  const requests: Array<{ path: string; body: Record<string, unknown>; headers: Headers }> = [];
  let activeController = new AbortController();
  const agent = createDedicatedServerLifecycleAgent(baseConfig({
    wait: async () => { activeController.abort(); },
    fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input.toString());
      requests.push({
        path: url.pathname,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        headers: new Headers(init?.headers),
      });
      return url.pathname.endsWith("/heartbeat")
        ? response({ status: "accepted", serverInstanceId: "server-1", serverStatus: "ready" })
        : response({ status: requests.at(-1)?.body.event === "renew" ? "renewed" :
            requests.at(-1)?.body.event, matchId, idempotent: false });
    },
  }));

  await assert.rejects(agent.startMatch(matchId), /fresh accepted heartbeat/);
  await agent.run(activeController.signal);
  await agent.startMatch(matchId);
  activeController = new AbortController();
  await agent.run(activeController.signal);
  await agent.completeMatch(matchId, "team_0_win");

  const lifecycle = requests.filter(item => item.path === "/internal/matches/lifecycle");
  assert.deepEqual(lifecycle.map(item => [item.body.event, item.body.sequence]), [
    ["started", 0], ["renew", 1], ["completed", 2],
  ]);
  assert.equal(requests.filter(item => item.path === "/internal/servers/heartbeat").length, 2);
  for (const item of requests) {
    assert.equal(item.headers.get("authorization"), "Bearer " + heartbeatToken);
    assert.equal(item.headers.get("x-psz-process-credential"), processCredential);
    assert.equal(item.headers.get("content-type"), "application/json");
  }
  assert.equal(agent.getActiveMatchId(), null);
});

test("watchdog reports control-plane loss once after the configured silence threshold", async () => {
  let currentTime = 0;
  let waits = 0;
  const lost: string[] = [];
  const controller = new AbortController();
  const agent = createDedicatedServerLifecycleAgent(baseConfig({
    now: () => currentTime,
    fetcher: async () => response({ error: "temporarily_unavailable" }, 503),
    onControlPlaneLost: reason => lost.push(reason),
    wait: async (_milliseconds: number, signal: AbortSignal) => {
      waits += 1;
      currentTime += 1_000;
      if (waits === 3) controller.abort();
      if (signal.aborted) return;
    },
  }));

  await agent.run(controller.signal);
  assert.deepEqual(lost, ["heartbeat_failed"]);
  assert.equal(waits, 3);
});

test("successful control-plane round trip restores service after a watchdog alarm", async () => {
  let currentTime = 0;
  let requestCount = 0;
  let waits = 0;
  const events: string[] = [];
  const controller = new AbortController();
  const agent = createDedicatedServerLifecycleAgent(baseConfig({
    now: () => currentTime,
    fetcher: async () => {
      requestCount += 1;
      if (requestCount === 1) {
        currentTime = 2_000;
        return response({ error: "temporarily_unavailable" }, 503);
      }
      return response({ status: "accepted", serverInstanceId: "server-1", serverStatus: "ready" });
    },
    onControlPlaneLost: reason => events.push("lost:" + reason),
    onControlPlaneRestored: () => events.push("restored"),
    wait: async (_milliseconds: number, signal: AbortSignal) => {
      waits += 1;
      currentTime = 2_100;
      if (waits === 2) controller.abort();
      if (signal.aborted) return;
    },
  }));

  await agent.run(controller.signal);
  assert.deepEqual(events, ["lost:heartbeat_failed", "restored"]);
});

test("a completed lifecycle request cannot make a stale heartbeat fresh for the next match", async () => {
  let currentTime = 0;
  const controller = new AbortController();
  const agent = createDedicatedServerLifecycleAgent(baseConfig({
    now: () => currentTime,
    fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith("/heartbeat")) {
        return response({ status: "accepted", serverInstanceId: "server-1", serverStatus: "ready" });
      }
      const body = JSON.parse(String(init?.body)) as { event: string; matchId: string };
      return response({ status: body.event, matchId: body.matchId, idempotent: false });
    },
    wait: async () => { controller.abort(); },
  }));

  await agent.run(controller.signal);
  await agent.startMatch(matchId);
  await agent.completeMatch(matchId, "team_0_win");

  // Lifecycle success must not refresh the timestamp of the last accepted heartbeat.
  currentTime = 2_000;
  await assert.rejects(
    agent.startMatch("10000000-0000-4000-8000-000000000002"),
    /fresh accepted heartbeat/,
  );
});

test("agent rejects insecure origins, malformed credentials and unsafe timing", () => {
  assert.throws(() => createDedicatedServerLifecycleAgent(baseConfig({ apiOrigin: "http://api.example" })));
  assert.throws(() => createDedicatedServerLifecycleAgent(baseConfig({ heartbeatToken: "invalid" })));
  assert.throws(() => createDedicatedServerLifecycleAgent(baseConfig({ processGeneration: 0 })));
  assert.throws(() => createDedicatedServerLifecycleAgent(baseConfig({ maxControlPlaneSilenceMs: 120_000 })));
});


test("agent rejects concurrent run loops and allows the same instance to restart after stopping", async () => {
  let releaseFirstWait: (() => void) | undefined;
  let waitCount = 0;
  const firstController = new AbortController();
  const secondController = new AbortController();
  const agent = createDedicatedServerLifecycleAgent(baseConfig({
    fetcher: async () => response({ status: "accepted", serverInstanceId: "server-1", serverStatus: "ready" }),
    wait: async (_milliseconds: number, signal: AbortSignal) => {
      waitCount += 1;
      if (waitCount === 1) {
        await new Promise<void>(resolve => {
          releaseFirstWait = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } else {
        secondController.abort();
      }
    },
  }));

  const firstRun = agent.run(firstController.signal);
  while (!releaseFirstWait) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(agent.run(new AbortController().signal), /already running/);
  firstController.abort();
  releaseFirstWait();
  await firstRun;

  await agent.run(secondController.signal);
  assert.equal(waitCount, 2);
});
