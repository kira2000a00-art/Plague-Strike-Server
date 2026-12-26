import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createDedicatedServerHeartbeatHttpHandler } from "./dedicated-server-heartbeat-http-handler.js";
import { createDedicatedServerMatchLifecycleHttpHandler } from "./dedicated-server-match-lifecycle-http-handler.js";

type FixtureCase = {
  id: string;
  method?: string;
  contentType?: string;
  headers?: Record<string, string>;
  request?: Record<string, unknown>;
  rawBody?: string;
  rawBodyBase64?: string;
  bodyGenerator?: { kind: "repeat-utf8"; byteLength: number };
  registryResult?: string;
  storeResult?: unknown;
  expected: { httpStatus: number; body: unknown };
};

type FixtureFile = {
  protocol: string;
  version: number;
  heartbeat: { cases: FixtureCase[] };
  matchLifecycle: { cases: FixtureCase[] };
};

const fixture = JSON.parse(
  readFileSync(new URL("../test/fixtures/dedicated-server-lifecycle-v1.json", import.meta.url), "utf8"),
) as FixtureFile;

const token = "pszsrv_" + "A".repeat(43);
const processCredential = "pszproc_" + "B".repeat(43);
const serverInstanceId = "10000000-0000-4000-8000-000000000001";

test("shared lifecycle fixture metadata and vector identities are stable", () => {
  assert.equal(fixture.protocol, "psz-dedicated-server-lifecycle");
  assert.equal(fixture.version, 1);
  assert.equal(fixture.heartbeat.cases.length, 18);
  assert.equal(fixture.matchLifecycle.cases.length, 20);

  const ids = [
    ...fixture.heartbeat.cases.map(vector => vector.id),
    ...fixture.matchLifecycle.cases.map(vector => vector.id),
  ];
  assert.equal(new Set(ids).size, ids.length, "fixture case IDs must be globally unique");
  assert.ok(ids.every(id => id.length > 0), "every fixture case must have a non-empty ID");
});

function bodyFor(vector: FixtureCase): BodyInit | undefined {
  if (vector.request !== undefined) return JSON.stringify(vector.request);
  if (vector.rawBody !== undefined) return vector.rawBody;
  if (vector.rawBodyBase64 !== undefined) {
    return Uint8Array.from(Buffer.from(vector.rawBodyBase64, "base64")).buffer;
  }
  if (vector.bodyGenerator?.kind === "repeat-utf8") {
    return "x".repeat(vector.bodyGenerator.byteLength);
  }
  return undefined;
}

function requestFor(path: string, vector: FixtureCase): Request {
  const method = vector.method ?? "POST";
  const headers = new Headers({
    authorization: "Bearer " + token,
    "x-psz-process-credential": processCredential,
    "content-type": vector.contentType ?? "application/json",
  });
  for (const [name, value] of Object.entries(vector.headers ?? {})) headers.set(name, value);
  const body = bodyFor(vector);
  return new Request("https://api.example" + path, {
    method,
    headers,
    ...(method === "GET" || body === undefined ? {} : { body }),
  });
}

test("shared heartbeat JSON vectors match the Backend HTTP handler", async t => {
  for (const vector of fixture.heartbeat.cases) {
    await t.test(vector.id, async () => {
      const handler = createDedicatedServerHeartbeatHttpHandler({
        registry: {
          async heartbeat() {
            if (vector.registryResult === "throws") throw new Error("fixture outage");
            if (vector.registryResult === "replayed") return { status: "replayed" };
            if (vector.registryResult === "stale_process") return { status: "stale_process" };
            if (vector.registryResult === "not_found") return { status: "not_found" };
            return { status: "accepted", serverInstanceId, serverStatus: "ready" };
          },
        },
      });
      const response = await handler(requestFor("/internal/servers/heartbeat", vector));
      assert.equal(response.status, vector.expected.httpStatus);
      assert.deepEqual(await response.json(), vector.expected.body);
    });
  }
});

test("shared match lifecycle JSON vectors match the Backend HTTP handler", async t => {
  for (const vector of fixture.matchLifecycle.cases) {
    await t.test(vector.id, async () => {
      const handler = createDedicatedServerMatchLifecycleHttpHandler({
        store: {
          async recordLifecycleEvent() {
            if (vector.storeResult === "throws") throw new Error("fixture outage");
            return (vector.storeResult ?? { status: "accepted", event: "started", idempotent: false }) as never;
          },
        },
      });
      const response = await handler(requestFor("/internal/matches/lifecycle", vector));
      assert.equal(response.status, vector.expected.httpStatus);
      assert.deepEqual(await response.json(), vector.expected.body);
    });
  }
});
