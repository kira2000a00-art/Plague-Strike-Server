import assert from "node:assert/strict";
import test from "node:test";
import { createDedicatedServerControlHttpHandler } from "./dedicated-server-control-http-handler.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "./service-request-auth.js";

const secret = "dedicated-server-orchestrator-secret-at-least-32-bytes";
const serverId = "10000000-0000-4000-8000-000000000001";
const registration = {
  registrationRequestId: "30000000-0000-4000-8000-000000000003",
  providerServerId: "provider-instance-1001",
  region: "europe",
  buildId: "psz-0.1.0",
  gamePort: 7777,
  maxPlayers: 16,
  heartbeatToken: "pszsrv_" + "H".repeat(43),
  admissionCredential: "pszproc_" + "A".repeat(43),
};

function setup(options: { permissions?: string[]; registrationConflict?: boolean } = {}) {
  const nonces = new Set<string>();
  const signer = createServiceRequestSigner({ keyId: "orchestrator-v1", secret });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "orchestrator-v1": {
        secret,
        principalId: "server-orchestrator",
        permissions: options.permissions ?? [
          "server:register", "server:maintenance", "server:drain", "server:terminate", "server:credential:rotate",
        ],
      },
    },
    nonceStore: {
      async claim(principalId, nonce) {
        const key = principalId + ":" + nonce;
        if (nonces.has(key)) return false;
        nonces.add(key);
        return true;
      },
    },
  });
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const registry = {
    async provision(command: unknown) {
      calls.push({ method: "provision", args: [command] });
      if (options.registrationConflict) return "registration_conflict" as const;
      const input = command as typeof registration;
      const replay = calls.filter(call => call.method === "provision").length > 1;
      return { serverInstanceId: serverId, heartbeatToken: input.heartbeatToken, admissionCredential: input.admissionCredential, processGeneration: 1, status: "provisioning" as const, registration: replay ? "replayed" as const : "created" as const };
    },
    async rotateAdmissionCredential(id: string, command: unknown) {
      calls.push({ method: "rotateAdmissionCredential", args: [id, command] });
      const rotation = command as { expectedProcessGeneration: number; admissionCredential: string };
      return { serverInstanceId: id, admissionCredential: rotation.admissionCredential, processGeneration: rotation.expectedProcessGeneration + 1 };
    },
    async markStale(options: unknown) {
      calls.push({ method: "markStale", args: [options] });
      return 3;
    },
    async markDraining(id: string) {
      calls.push({ method: "markDraining", args: [id] });
      return "draining" as const;
    },
    async markTerminated(id: string) {
      calls.push({ method: "markTerminated", args: [id] });
      return {
        status: "termination_queued" as const,
        operationId: "20000000-0000-4000-8000-000000000002",
      };
    },
  };
  const operations = {
    async getSummary() {
      calls.push({ method: "getSummary", args: [] });
      return {
        pending: 2, processing: 1, completed: 9, deadLetter: 1,
        expiredLeases: 0, oldestPendingAgeSeconds: 17,
      };
    },
    async retryDeadLetter(id: string) {
      calls.push({ method: "retryDeadLetter", args: [id] });
      return "requeued" as const;
    },
  };
  const rotationRequests = {
    async enqueue(input: { serverInstanceId: string; operationId: string; expectedProcessGeneration: number }) {
      calls.push({ method: "enqueueRotationRequest", args: [input] });
      return {
        status: "queued" as const,
        request: {
          operationId: input.operationId,
          serverInstanceId: input.serverInstanceId,
          expectedProcessGeneration: input.expectedProcessGeneration,
          requestStatus: "pending" as const,
        },
      };
    },
  };
  const handler = createDedicatedServerControlHttpHandler({
    authenticator,
    registry,
    operations,
    rotationRequests,
    staleAfterSeconds: 30,
    provisioningTimeoutSeconds: 300,
  });
  function request(path: string, body: unknown) {
    const raw = JSON.stringify(body);
    const signed = signer.sign({ method: "POST", path, body: raw });
    return new Request("https://api.example" + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-psz-service-key-id": signed.keyId,
        "x-psz-service-timestamp": signed.timestamp,
        "x-psz-service-nonce": signed.nonce,
        "x-psz-service-signature": signed.signature,
      },
      body: raw,
    });
  }
  return { handler, request, calls, authenticator };
}

test("durable credential rotation endpoint accepts only an operation ID and expected generation", async () => {
  const { handler, request, calls } = setup();
  const operationId = "40000000-0000-4000-8000-000000000004";
  const path = "/internal/servers/" + serverId + "/credential-rotation-requests";
  const response = await handler(request(path, { operationId, expectedProcessGeneration: 7 }));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    status: "queued",
    operationId,
    serverInstanceId: serverId,
  });
  assert.deepEqual(calls, [{
    method: "enqueueRotationRequest",
    args: [{ serverInstanceId: serverId, operationId, expectedProcessGeneration: 7 }],
  }]);

  const invalid = await handler(request(path, {
    operationId,
    expectedProcessGeneration: 7,
    admissionCredential: "pszproc_" + "S".repeat(43),
  }));
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, 1);
});

test("durable credential rotation endpoint returns existing operation state without secret material", async () => {
  const base = setup();
  const operationId = "40000000-0000-4000-8000-000000000005";
  const handler = createDedicatedServerControlHttpHandler({
    authenticator: base.authenticator,
    registry: {
      async provision() { throw new Error("not used"); },
      async markStale() { return 0; },
      async markDraining() { return "draining" as const; },
      async rotateAdmissionCredential() { return "busy" as const; },
      async markTerminated() { return "still_in_use" as const; },
    },
    operations: {
      async getSummary() { return { pending: 0, processing: 0, completed: 0, deadLetter: 0, expiredLeases: 0, oldestPendingAgeSeconds: null }; },
      async retryDeadLetter() { return "not_found" as const; },
    },
    rotationRequests: {
      async enqueue(input) {
        return {
          status: "existing" as const,
          request: {
            ...input,
            requestStatus: "accepted" as const,
            operationStatus: "processing",
            phase: "process_fenced",
          },
        };
      },
    },
    staleAfterSeconds: 30,
    provisioningTimeoutSeconds: 300,
  });
  const response = await handler(base.request(
    "/internal/servers/" + serverId + "/credential-rotation-requests",
    { operationId, expectedProcessGeneration: 7 },
  ));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    status: "accepted",
    operationId,
    serverInstanceId: serverId,
    operationStatus: "processing",
    phase: "process_fenced",
  });
});

test("durable credential rotation endpoint maps idempotency and active-request conflicts", async () => {
  const base = setup();
  const buildHandler = (result: unknown) => createDedicatedServerControlHttpHandler({
    authenticator: base.authenticator,
    registry: {
      async provision() { throw new Error("not used"); },
      async markStale() { return 0; },
      async markDraining() { return "draining" as const; },
      async rotateAdmissionCredential() { return "busy" as const; },
      async markTerminated() { return "still_in_use" as const; },
    },
    operations: {
      async getSummary() { return { pending: 0, processing: 0, completed: 0, deadLetter: 0, expiredLeases: 0, oldestPendingAgeSeconds: null }; },
      async retryDeadLetter() { return "not_found" as const; },
    },
    rotationRequests: { async enqueue() { return result as never; } },
    staleAfterSeconds: 30,
    provisioningTimeoutSeconds: 300,
  });
  const path = "/internal/servers/" + serverId + "/credential-rotation-requests";
  const body = { operationId: "40000000-0000-4000-8000-000000000006", expectedProcessGeneration: 7 };
  const idempotencyHandler = buildHandler({ status: "idempotency_conflict" });
  const idempotency = await idempotencyHandler(base.request(path, body));
  assert.equal(idempotency.status, 409);
  assert.deepEqual(await idempotency.json(), { error: "IDEMPOTENCY_KEY_CONFLICT" });
  const active = await buildHandler({ status: "already_pending" })(base.request(path, body));
  assert.equal(active.status, 409);
  assert.deepEqual(await active.json(), { error: "ROTATION_ALREADY_PENDING" });
});

test("orchestrator registers a provider-created server and receives its heartbeat credential once", async () => {
  const { handler, request, calls } = setup();
  const response = await handler(request("/internal/servers/register", registration));
  assert.equal(response.status, 201);
  const result = await response.json() as Record<string, unknown>;
  assert.equal(result.serverInstanceId, serverId);
  assert.equal(result.status, "provisioning");
  assert.equal(result.heartbeatToken, registration.heartbeatToken);
  assert.equal(result.admissionCredential, registration.admissionCredential);
  assert.equal(result.processGeneration, 1);
  const retry = await handler(request("/internal/servers/register", registration));
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), result);
  assert.equal(calls.filter(call => call.method === "provision").length, 2);
  assert.deepEqual(calls[0], { method: "provision", args: [registration] });
  assert.deepEqual(calls[1], { method: "provision", args: [registration] });
});

test("orchestrator receives an explicit conflict when a registration key is reused with different data", async () => {
  const { handler, request } = setup({ registrationConflict: true });
  const response = await handler(request("/internal/servers/register", registration));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "REGISTRATION_CONFLICT" });
});

test("orchestrator sweep and lifecycle transitions require exact permissions and validated command bodies", async () => {
  const { handler, request, calls } = setup();
  const sweep = await handler(request("/internal/servers/sweep-stale", {}));
  assert.equal(sweep.status, 200);
  assert.deepEqual(await sweep.json(), { status: "completed", markedOffline: 3 });
  const rotationCommand = { expectedProcessGeneration: 1, admissionCredential: "pszproc_" + "C".repeat(43) };
  const rotated = await handler(request("/internal/servers/" + serverId + "/rotate-admission-credential", rotationCommand));
  assert.equal(rotated.status, 200);
  assert.deepEqual(await rotated.json(), { status: "credential_rotated", serverInstanceId: serverId, processGeneration: 2, admissionCredential: rotationCommand.admissionCredential });
  const drain = await handler(handlerRequest("/internal/servers/" + serverId + "/drain"));
  assert.equal(drain.status, 200);
  assert.deepEqual(await drain.json(), { status: "draining", serverInstanceId: serverId });
  const terminate = await handler(request("/internal/servers/" + serverId + "/terminate", {}));
  assert.equal(terminate.status, 202);
  assert.deepEqual(await terminate.json(), {
    status: "termination_queued",
    operationId: "20000000-0000-4000-8000-000000000002",
    serverInstanceId: serverId,
  });
  assert.deepEqual(calls.map(x => x.method), ["markStale", "rotateAdmissionCredential", "markDraining", "markTerminated"]);
  assert.deepEqual(calls[1]?.args, [serverId, rotationCommand]);
  assert.deepEqual(calls[0]?.args, [{ staleAfterSeconds: 30, provisioningTimeoutSeconds: 300, limit: 1000 }]);

  function handlerRequest(path: string) { return request(path, {}); }
});

test("orchestrator reports safe conflicts for active-server credential rotation", async () => {
  const base = setup();
  const handler = createDedicatedServerControlHttpHandler({
    authenticator: base.authenticator,
    registry: {
      async provision() { throw new Error("not used"); },
      async markStale() { return 0; },
      async markDraining() { return "draining" as const; },
      async rotateAdmissionCredential() { return "busy" as const; },
      async markTerminated() { return "still_in_use" as const; },
    },
    operations: {
      async getSummary() { return { pending: 0, processing: 0, completed: 0, deadLetter: 0, expiredLeases: 0, oldestPendingAgeSeconds: null }; },
      async retryDeadLetter() { return "not_found" as const; },
    },
    staleAfterSeconds: 30,
    provisioningTimeoutSeconds: 300,
  });
  const response = await handler(base.request("/internal/servers/" + serverId + "/rotate-admission-credential", {
    expectedProcessGeneration: 2,
    admissionCredential: "pszproc_" + "D".repeat(43),
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "SERVER_PROCESS_MUST_BE_INACTIVE" });
});

test("orchestrator can inspect provider operation backlog and lease health", async () => {
  const { handler, request, calls } = setup();
  const response = await handler(request("/internal/provider-operations/summary", {}));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ok",
    pending: 2,
    processing: 1,
    completed: 9,
    deadLetter: 1,
    expiredLeases: 0,
    oldestPendingAgeSeconds: 17,
  });
  assert.deepEqual(calls, [{ method: "getSummary", args: [] }]);
});

test("orchestrator exposes worker liveness only through the authenticated maintenance route", async () => {
  const base = setup();
  const summary = {
    activeWorkers: 2,
    staleWorkers: 1,
    stoppedWorkers: 3,
    oldestHeartbeatAgeSeconds: 75,
    heartbeatMaxAgeSeconds: 30,
  };
  const handler = createDedicatedServerControlHttpHandler({
    authenticator: base.authenticator,
    registry: {
      async provision() { throw new Error("not used"); },
      async markStale() { return 0; },
      async markDraining() { return "draining" as const; },
      async rotateAdmissionCredential(id: string, command: unknown) {
        const rotation = command as { expectedProcessGeneration: number; admissionCredential: string };
        return { serverInstanceId: id, admissionCredential: rotation.admissionCredential, processGeneration: rotation.expectedProcessGeneration + 1 };
      },
      async markTerminated() { return "still_in_use" as const; },
    },
    operations: {
      async getSummary() { return { pending: 0, processing: 0, completed: 0, deadLetter: 0, expiredLeases: 0, oldestPendingAgeSeconds: null }; },
      async retryDeadLetter() { return "not_found" as const; },
    },
    workers: { async getSummary() { return summary; } },
    staleAfterSeconds: 30,
    provisioningTimeoutSeconds: 300,
  });

  const response = await handler(base.request("/internal/provider-workers/summary", {}));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok", ...summary });
});

test("orchestrator can explicitly retry a dead-lettered provider operation", async () => {
  const { handler, request, calls } = setup();
  const operationId = "20000000-0000-4000-8000-000000000002";
  const response = await handler(request("/internal/provider-operations/" + operationId + "/retry", {}));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: "requeued", operationId });
  assert.deepEqual(calls, [{ method: "retryDeadLetter", args: [operationId] }]);
});

test("orchestrator endpoint rejects missing credentials, wrong permissions and replay", async () => {
  const { handler, request } = setup({ permissions: ["server:register"] });
  const noCredentials = await handler(new Request("https://api.example/internal/servers/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(registration),
  }));
  assert.equal(noCredentials.status, 401);

  const forbidden = await handler(request("/internal/servers/sweep-stale", {}));
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: "SERVICE_PERMISSION_DENIED" });
  const forbiddenRotation = await handler(request("/internal/servers/" + serverId + "/rotate-admission-credential", {
    expectedProcessGeneration: 1,
    admissionCredential: "pszproc_" + "C".repeat(43),
  }));
  assert.equal(forbiddenRotation.status, 403);
  assert.deepEqual(await forbiddenRotation.json(), { error: "SERVICE_PERMISSION_DENIED" });

  const forbiddenDurableRotation = await handler(request(
    "/internal/servers/" + serverId + "/credential-rotation-requests",
    { operationId: "40000000-0000-4000-8000-000000000007", expectedProcessGeneration: 1 },
  ));
  assert.equal(forbiddenDurableRotation.status, 403);
  assert.deepEqual(await forbiddenDurableRotation.json(), { error: "SERVICE_PERMISSION_DENIED" });

  const authorizedSetup = setup();
  const first = authorizedSetup.request("/internal/servers/sweep-stale", {});
  const signedHeaders = Object.fromEntries(first.headers.entries());
  const raw = "{}";
  const signed = createServiceRequestSigner({ keyId: "orchestrator-v1", secret }).sign({
    method: "POST", path: "/internal/servers/sweep-stale", body: raw,
  });
  const replayRequest = () => new Request("https://api.example/internal/servers/sweep-stale", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-psz-service-key-id": signed.keyId,
      "x-psz-service-timestamp": signed.timestamp,
      "x-psz-service-nonce": signed.nonce,
      "x-psz-service-signature": signed.signature,
    },
    body: raw,
  });
  assert.equal((await authorizedSetup.handler(replayRequest())).status, 200);
  const replay = await authorizedSetup.handler(replayRequest());
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { error: "SERVICE_REQUEST_REPLAYED" });
  assert.ok(signedHeaders["x-psz-service-key-id"]);
});

test("orchestrator rejects browser requests, malformed registration and extra action fields", async () => {
  const { handler, request } = setup();
  const browser = request("/internal/servers/register", registration);
  const browserRequest = new Request(browser.url, {
    method: "POST",
    headers: { ...Object.fromEntries(browser.headers.entries()), origin: "https://game.example" },
    body: JSON.stringify(registration),
  });
  assert.equal((await handler(browserRequest)).status, 403);

  assert.equal((await handler(request("/internal/servers/register", {
    ...registration,
    providerServerId: "../attacker",
  }))).status, 400);
  assert.equal((await handler(request("/internal/servers/sweep-stale", { force: true }))).status, 400);
  assert.equal((await handler(request("/internal/servers/" + serverId + "/rotate-admission-credential", {}))).status, 400);
  assert.equal((await handler(request("/internal/servers/not-a-uuid/drain", {}))).status, 404);
});

test("orchestrator reports safe conflicts and unavailable registry operations", async () => {
  const base = setup();
  const conflictHandler = createDedicatedServerControlHttpHandler({
    authenticator: base.authenticator,
    registry: {
      async provision() { throw new Error("database detail"); },
      async markStale() { throw new Error("database detail"); },
      async markDraining() { return "invalid_state"; },
      async rotateAdmissionCredential() { return "terminated"; },
      async markTerminated() { return "still_in_use"; },
    },
    operations: {
      async retryDeadLetter() { return "not_dead_letter"; },
      async getSummary() { return { pending: 0, processing: 0, completed: 0, deadLetter: 0, expiredLeases: 0, oldestPendingAgeSeconds: null }; },
    },
    staleAfterSeconds: 30,
    provisioningTimeoutSeconds: 300,
  });
  const drain = await conflictHandler(base.request("/internal/servers/" + serverId + "/drain", {}));
  assert.equal(drain.status, 409);
  assert.deepEqual(await drain.json(), { error: "SERVER_STATE_CONFLICT" });
  const terminate = await conflictHandler(base.request("/internal/servers/" + serverId + "/terminate", {}));
  assert.equal(terminate.status, 409);
  assert.deepEqual(await terminate.json(), { error: "SERVER_STILL_IN_USE" });
  const register = await conflictHandler(base.request("/internal/servers/register", registration));
  assert.equal(register.status, 503);
  assert.deepEqual(await register.json(), { error: "SERVER_CONTROL_UNAVAILABLE" });
});
