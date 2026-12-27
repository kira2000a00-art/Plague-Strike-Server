import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CommunityAgentHttpClient,
  CommunityAgentHttpError,
  type CommunityAgentHeartbeatInput,
} from "./community-agent-http-client.js";

const token = "psza_" + "a".repeat(43);
const generation = randomUUID();
const serverId = randomUUID();
const commandId = randomUUID();

function createClient(fetcher: typeof fetch) {
  return new CommunityAgentHttpClient({
    apiOrigin: "https://api.example.test",
    agentCredential: token,
    processGeneration: generation,
    fetcher,
  });
}

const heartbeat: CommunityAgentHeartbeatInput = {
  agentVersion: "1.0.0",
  serverProcessState: "running",
  serverBuild: "psz-0.1.0",
  currentMap: "de_dust2",
  currentMode: "containment",
  playerCount: 4,
  telemetry: { cpuPercent: 21.5, memoryBytes: 1024, diskFreeBytes: 4096 },
};

function commandResponse() {
  return {
    commandId,
    communityServerId: serverId,
    operation: "server.restart",
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    idempotencyKey: "restart-1",
    parameters: {},
    protocolVersion: 1,
  };
}

test("Community Agent HTTP client advances heartbeat sequence across lost responses", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls += 1;
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body, headers: new Headers(init?.headers) });
    if (calls === 1) throw new Error("simulated network disconnect");
    return new Response(JSON.stringify({
      accepted: true,
      serverTime: new Date().toISOString(),
      nextHeartbeatSeconds: 15,
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = createClient(fetcher);

  await assert.rejects(client.heartbeat(heartbeat), (error: unknown) =>
    error instanceof CommunityAgentHttpError && error.code === "CONTROL_PLANE_UNREACHABLE");
  const result = await client.heartbeat(heartbeat);

  assert.equal(result.nextHeartbeatSeconds, 15);
  assert.deepEqual(requests.map(request => request.body.sequence), [1, 2]);
  assert.equal(requests[0]?.url, "https://api.example.test/v1/community-agent/heartbeat");
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer " + token);
  assert.equal(requests[1]?.body.processGeneration, generation);
});

test("Community Agent HTTP client long-polls, validates one command, and uses a timeout above 25 seconds", async () => {
  const captured: Array<{ url: string; body: Record<string, unknown>; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    captured.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      init,
    });
    return new Response(JSON.stringify({ commands: [commandResponse()] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = createClient(fetcher);
  const result = await client.poll(25);

  assert.equal(result?.commandId, commandId);
  assert.equal(captured[0]?.url, "https://api.example.test/v1/community-agent/commands/poll");
  assert.equal(captured[0]?.body.waitSeconds, 25);
  assert.equal(captured[0]?.body.processGeneration, generation);
  assert.equal(captured[0]?.init?.redirect, "error");
  assert.equal(captured[0]?.init?.cache, "no-store");
});

test("Community Agent HTTP client sends acknowledgement and result transitions to exact command routes", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ status: "accepted" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = createClient(fetcher);

  assert.equal(await client.acknowledge(commandId, "accepted"), "accepted");
  assert.equal(await client.reportResult({
    commandId,
    state: "succeeded",
    resultCode: "process_restarted",
    safeMessage: "Dedicated Server restarted.",
  }), "accepted");

  assert.equal(requests[0]?.url, `https://api.example.test/v1/community-agent/commands/${commandId}/ack`);
  assert.deepEqual(requests[0]?.body, { processGeneration: generation, state: "accepted" });
  assert.equal(requests[1]?.url, `https://api.example.test/v1/community-agent/commands/${commandId}/result`);
  assert.deepEqual(requests[1]?.body, {
    processGeneration: generation,
    state: "succeeded",
    resultCode: "process_restarted",
    safeMessage: "Dedicated Server restarted.",
  });
});

test("Community Agent HTTP client rejects malformed protocol responses and invalid inputs", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({ commands: [commandResponse(), commandResponse()] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const client = createClient(fetcher);

  await assert.rejects(client.poll(0), (error: unknown) =>
    error instanceof CommunityAgentHttpError && error.code === "INVALID_POLL_RESPONSE");
  await assert.rejects(client.poll(26), /wait must be from 0 to 25/);
  await assert.rejects(client.heartbeat({ ...heartbeat, playerCount: -1 }), /Invalid Community Agent heartbeat snapshot/);
  await assert.rejects(client.acknowledge(commandId, "accepted", "INVALID CODE"), /Invalid Community Agent acknowledgement/);
  await assert.rejects(client.reportResult({ commandId, state: "failed", safeMessage: 123 as unknown as string }), /Invalid Community Agent command result/);
  for (const safeMessage of ["\t", "\n", "\r", "\u0000", "x".repeat(1001)]) {
    await assert.rejects(client.reportResult({ commandId, state: "failed", safeMessage }), /Invalid Community Agent command result/);
  }
});

test("Community Agent HTTP client requires exact HTTPS origin and valid credentials", () => {
  const fetcher: typeof fetch = async () => new Response("{}", { status: 200 });
  assert.throws(() => new CommunityAgentHttpClient({
    apiOrigin: "http://api.example.test",
    agentCredential: token,
    processGeneration: generation,
    fetcher,
  }), /configuration is invalid/);
  assert.throws(() => new CommunityAgentHttpClient({
    apiOrigin: "https://api.example.test/path",
    agentCredential: token,
    processGeneration: generation,
    fetcher,
  }), /configuration is invalid/);
  assert.throws(() => new CommunityAgentHttpClient({
    apiOrigin: "https://api.example.test",
    agentCredential: "not-a-token",
    processGeneration: generation,
    fetcher,
  }), /configuration is invalid/);
});

test("Community Agent HTTP client prevents overlapping poll and heartbeat requests", async () => {
  let releasePoll!: (response: Response) => void;
  const pollResponse = new Promise<Response>(resolve => { releasePoll = resolve; });
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    if (url.endsWith("/commands/poll")) return pollResponse;
    return new Response(JSON.stringify({
      accepted: true,
      serverTime: new Date().toISOString(),
      nextHeartbeatSeconds: 15,
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = createClient(fetcher);
  const firstPoll = client.poll(0);
  await Promise.resolve();
  await assert.rejects(client.poll(0), /POLL_ALREADY_IN_PROGRESS/);
  releasePoll(new Response(JSON.stringify({ commands: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
  assert.equal(await firstPoll, null);

  let releaseHeartbeat!: (response: Response) => void;
  const heartbeatResponse = new Promise<Response>(resolve => { releaseHeartbeat = resolve; });
  const heartbeatClient = createClient(async () => heartbeatResponse);
  const firstHeartbeat = heartbeatClient.heartbeat(heartbeat);
  await Promise.resolve();
  await assert.rejects(heartbeatClient.heartbeat(heartbeat), /HEARTBEAT_ALREADY_IN_PROGRESS/);
  releaseHeartbeat(new Response(JSON.stringify({
    accepted: true,
    serverTime: new Date().toISOString(),
    nextHeartbeatSeconds: 15,
  }), { status: 200, headers: { "content-type": "application/json" } }));
  assert.equal((await firstHeartbeat).nextHeartbeatSeconds, 15);
});
