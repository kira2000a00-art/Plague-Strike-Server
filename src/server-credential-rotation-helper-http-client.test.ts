import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import { test } from "node:test";
import {
  CredentialRotationHelperHttpClient,
  CredentialRotationHelperTransportError,
} from "./server-credential-rotation-helper-http-client.js";

const OPERATION_ID = "123e4567-e89b-12d3-a456-426614174001";
const SERVER_ID = "123e4567-e89b-12d3-a456-426614174000";

function config(overrides: Record<string, unknown> = {}) {
  return {
    resolveHelperOrigin: () => "https://localhost:9443",
    caBundlePem: "not-a-real-ca",
    backendClientCertificatePem: "not-a-real-certificate",
    backendClientPrivateKeyPem: "not-a-real-private-key",
    ...overrides,
  };
}

test("helper HTTP client rejects non-HTTPS, path-bearing and credential-bearing origins", async () => {
  for (const origin of [
    "http://localhost:9443",
    "https://localhost:9443/untrusted-prefix",
    "https://user:password@localhost:9443",
    "https://localhost:9443?redirect=1",
  ]) {
    const client = new CredentialRotationHelperHttpClient(config({
      resolveHelperOrigin: () => origin,
    }) as never);
    await assert.rejects(
      () => client.performAction({
        operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
        action: "process_fenced", envelope: Buffer.from("PSZH"),
      }),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "invalid_input",
    );
  }
});

test("helper HTTP client rejects invalid operation identity, action and envelope bounds before resolving target", async () => {
  let resolutions = 0;
  const client = new CredentialRotationHelperHttpClient(config({
    resolveHelperOrigin: () => { resolutions += 1; return "https://localhost:9443"; },
  }) as never);

  await assert.rejects(() => client.performAction({
    operationId: "not-a-uuid", serverInstanceId: SERVER_ID,
    action: "process_fenced", envelope: Buffer.from("PSZH"),
  }), error => error instanceof CredentialRotationHelperTransportError && error.code === "invalid_input");

  await assert.rejects(() => client.performAction({
    operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
    action: "ready" as never, envelope: Buffer.from("PSZH"),
  }), error => error instanceof CredentialRotationHelperTransportError && error.code === "invalid_input");

  await assert.rejects(() => client.performAction({
    operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
    action: "process_fenced", envelope: Buffer.alloc(65_537),
  }), error => error instanceof CredentialRotationHelperTransportError && error.code === "invalid_input");

  assert.equal(resolutions, 0);
});

test("helper HTTP client rejects a backend certificate without the exact worker SPIFFE URI SAN", async () => {
  const client = new CredentialRotationHelperHttpClient(config() as never);
  await assert.rejects(
    () => client.performAction({
      operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
      action: "process_fenced", envelope: Buffer.from("PSZH"),
    }),
    error => error instanceof CredentialRotationHelperTransportError &&
      error.code === "invalid_client_identity",
  );
});

test("helper HTTP client validates timeout bounds at construction", () => {
  assert.throws(
    () => new CredentialRotationHelperHttpClient(config({ timeoutMs: 0 }) as never),
    error => error instanceof CredentialRotationHelperTransportError &&
      error.code === "invalid_input",
  );
});


const mtlsFixture = JSON.parse(readFileSync(
  new URL("./test-fixtures/credential-rotation-mtls.json", import.meta.url), "utf8",
)) as {
  caCertificatePem: string;
  backendClientCertificatePem: string;
  backendClientPrivateKeyPem: string;
  helperServerCertificatePem: string;
  helperServerPrivateKeyPem: string;
};

async function startMutualTlsHelper(response: {
  status?: number; contentType?: string; contentEncoding?: string; body?: Buffer;
} = {}) {
  const observed: { path?: string; body?: Buffer; tls?: string; peerSan?: string; headers?: IncomingMessage["headers"] } = {};
  const server = createServer({
    cert: mtlsFixture.helperServerCertificatePem,
    key: mtlsFixture.helperServerPrivateKeyPem,
    ca: mtlsFixture.caCertificatePem,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
  }, (request, reply) => {
    const socket = request.socket as TLSSocket;
    observed.path = request.url;
    observed.tls = socket.getProtocol() ?? undefined;
    observed.peerSan = socket.getPeerCertificate().subjectaltname;
    observed.headers = request.headers;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      observed.body = Buffer.concat(chunks);
      if (response.contentType !== undefined) reply.setHeader("Content-Type", response.contentType);
      else reply.setHeader("Content-Type", "application/vnd.psz.pszr-v1");
      if (response.contentEncoding !== undefined) reply.setHeader("Content-Encoding", response.contentEncoding);
      reply.statusCode = response.status ?? 200;
      reply.end(response.body ?? Buffer.from("PSZR-test-receipt"));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    server,
    observed,
    origin: `https://localhost:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}

function validMtlsConfig(origin: string) {
  return {
    resolveHelperOrigin: () => origin,
    caBundlePem: mtlsFixture.caCertificatePem,
    backendClientCertificatePem: mtlsFixture.backendClientCertificatePem,
    backendClientPrivateKeyPem: mtlsFixture.backendClientPrivateKeyPem,
    timeoutMs: 5_000,
    nowUnixMilliseconds: () => Date.parse("2026-12-27T12:00:00.000Z"),
  };
}

test("helper HTTP client sends exact PSZH bytes over TLS 1.3 mTLS and returns raw PSZR bytes", async () => {
  const helper = await startMutualTlsHelper();
  try {
    const envelope = Buffer.from([0x50, 0x53, 0x5a, 0x48, 0x00, 0xff, 0x10]);
    const client = new CredentialRotationHelperHttpClient(validMtlsConfig(helper.origin) as never);
    const receipt = await client.performAction({
      operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
      action: "secrets_staged", envelope,
    });
    assert.deepEqual(receipt, Buffer.from("PSZR-test-receipt"));
    assert.equal(helper.observed.path,
      `/v1/credential-rotations/${OPERATION_ID}/actions/secrets-staged`);
    assert.deepEqual(helper.observed.body, envelope);
    assert.equal(helper.observed.tls, "TLSv1.3");
    assert.ok(helper.observed.peerSan?.includes("URI:spiffe://psz/backend/credential-rotation-worker"));
    assert.equal(helper.observed.headers?.["content-type"], "application/vnd.psz.pszh-v1");
    assert.equal(helper.observed.headers?.accept, "application/vnd.psz.pszr-v1");
    assert.equal(helper.observed.headers?.["cache-control"], "no-store");
  } finally {
    await helper.close();
  }
});

test("helper HTTP client rejects a valid certificate whose URI SAN is not the backend worker identity", async () => {
  const client = new CredentialRotationHelperHttpClient({
    ...validMtlsConfig("https://localhost:9443"),
    backendClientCertificatePem: mtlsFixture.helperServerCertificatePem,
    backendClientPrivateKeyPem: mtlsFixture.helperServerPrivateKeyPem,
  } as never);
  await assert.rejects(
    () => client.performAction({
      operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
      action: "process_fenced", envelope: Buffer.from("PSZH"),
    }),
    error => error instanceof CredentialRotationHelperTransportError &&
      error.code === "invalid_client_identity",
  );
});

test("helper HTTP client rejects a helper certificate whose SPIFFE identity names another server", async () => {
  const helper = await startMutualTlsHelper();
  try {
    const client = new CredentialRotationHelperHttpClient(validMtlsConfig(helper.origin) as never);
    await assert.rejects(
      () => client.performAction({
        operationId: OPERATION_ID,
        serverInstanceId: "123e4567-e89b-12d3-a456-426614174002",
        action: "process_fenced", envelope: Buffer.from("PSZH"),
      }),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "tls_identity_rejected",
    );
  } finally {
    await helper.close();
  }
});

test("helper HTTP client rejects redirects, wrong media types and encoded receipt bodies", async () => {
  const cases = [
    { status: 302, contentType: "application/vnd.psz.pszr-v1" },
    { status: 200, contentType: "application/json" },
    { status: 200, contentType: "application/vnd.psz.pszr-v1", contentEncoding: "gzip" },
  ];
  for (const response of cases) {
    const helper = await startMutualTlsHelper(response);
    try {
      const client = new CredentialRotationHelperHttpClient(validMtlsConfig(helper.origin) as never);
      await assert.rejects(
        () => client.performAction({
          operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
          action: "process_fenced", envelope: Buffer.from("PSZH"),
        }),
        error => error instanceof CredentialRotationHelperTransportError &&
          (error.code === "helper_http_rejected" || error.code === "invalid_helper_response"),
      );
    } finally {
      await helper.close();
    }
  }
});

test("helper HTTP client rejects receipt bodies above the protocol size bound", async () => {
  const helper = await startMutualTlsHelper({
    body: Buffer.alloc(2_049), contentType: "application/vnd.psz.pszr-v1",
  });
  try {
    const client = new CredentialRotationHelperHttpClient(validMtlsConfig(helper.origin) as never);
    await assert.rejects(
      () => client.performAction({
        operationId: OPERATION_ID, serverInstanceId: SERVER_ID,
        action: "process_fenced", envelope: Buffer.from("PSZH"),
      }),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "helper_response_too_large",
    );
  } finally {
    await helper.close();
  }
});

// Test-only TLS fixtures are isolated from production certificate configuration.


test("Helper generation inspection uses mTLS read-only endpoint and binds exact operation and target generation", async () => {
  const body = Buffer.from(JSON.stringify({
    version: 1,
    inspection_id: "inspect-generation-8",
    operation_id: OPERATION_ID,
    server_instance_id: SERVER_ID,
    target_generation: "8",
    observed_generation: "8",
    process_state: "running",
    healthy: true,
    observed_at: "2026-12-27T11:59:00.000Z",
  }));
  const helper = await startMutualTlsHelper({
    body,
    contentType: "application/vnd.psz.helper-generation-inspection-v1+json",
  });
  try {
    const client = new CredentialRotationHelperHttpClient(validMtlsConfig(helper.origin) as never);
    const result = await client.inspectGeneration({
      operationId: OPERATION_ID, serverInstanceId: SERVER_ID, targetGeneration: 8n,
    });
    assert.equal(result.inspectionId, "inspect-generation-8");
    assert.equal(result.targetGeneration, 8n);
    assert.equal(result.observedGeneration, 8n);
    assert.equal(result.processState, "running");
    assert.equal(result.healthy, true);
    assert.equal(result.observedAt.toISOString(), "2026-12-27T11:59:00.000Z");
    assert.deepEqual(result.response, body);
    assert.equal(helper.observed.path,
      `/v1/credential-rotations/${OPERATION_ID}/generation-inspection?target_generation=8`);
    assert.equal(helper.observed.tls, "TLSv1.3");
    assert.ok(helper.observed.peerSan?.includes(`URI:spiffe://psz/backend/credential-rotation-worker`));
    assert.equal(helper.observed.headers?.accept, "application/vnd.psz.helper-generation-inspection-v1+json");
    assert.equal(helper.observed.headers?.["cache-control"], "no-store");
  } finally {
    await helper.close();
  }
});

test("Helper generation inspection rejects mismatched, unhealthy and stale observations", async () => {
  const invalidBodies = [
    {
      version: 1, inspection_id: "inspect-8", operation_id: OPERATION_ID, server_instance_id: SERVER_ID,
      target_generation: "8", observed_generation: "7", process_state: "running", healthy: true,
      observed_at: "2026-12-27T11:59:00.000Z",
    },
    {
      version: 1, inspection_id: "inspect-8", operation_id: OPERATION_ID, server_instance_id: SERVER_ID,
      target_generation: "8", observed_generation: "8", process_state: "stopped", healthy: false,
      observed_at: "2026-12-27T11:59:00.000Z",
    },
    {
      version: 1, inspection_id: "inspect-8", operation_id: OPERATION_ID, server_instance_id: SERVER_ID,
      target_generation: "8", observed_generation: "8", process_state: "running", healthy: true,
      observed_at: "2026-12-27T11:00:00.000Z",
    },
  ];
  for (const value of invalidBodies) {
    const helper = await startMutualTlsHelper({
      body: Buffer.from(JSON.stringify(value)),
      contentType: "application/vnd.psz.helper-generation-inspection-v1+json",
    });
    try {
      const client = new CredentialRotationHelperHttpClient(validMtlsConfig(helper.origin) as never);
      await assert.rejects(
        () => client.inspectGeneration({
          operationId: OPERATION_ID, serverInstanceId: SERVER_ID, targetGeneration: 8n,
        }),
        error => error instanceof CredentialRotationHelperTransportError &&
          error.code === "invalid_helper_response",
      );
    } finally {
      await helper.close();
    }
  }
});
