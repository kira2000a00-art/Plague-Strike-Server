import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:https";
import type { TLSSocket } from "node:tls";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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


const FIXTURE_SERVER_ID = "4f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const FIXTURE_OPERATION_ID = "3f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const RECEIPT_TYPE = "application/vnd.psz.pszr-v1";
const ENVELOPE_TYPE = "application/vnd.psz.pszh-v1";

async function readFixture(name: string): Promise<Buffer> {
  const encoded = await readFile(new URL(`../test/fixtures/${name}`, import.meta.url), "utf8");
  return Buffer.from(encoded.trim(), "base64");
}

async function createMutualTlsTestServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const [ca, certificate, privateKey] = await Promise.all([
    readFixture("credential-rotation-mtls-ca.pem.b64"),
    readFixture("credential-rotation-mtls-helper.pem.b64"),
    readFixture("credential-rotation-mtls-helper-key.pem.b64"),
  ]);
  const server = createServer({
    key: privateKey, cert: certificate, ca, requestCert: true, rejectUnauthorized: true,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
  }, handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return { server, ca, origin: `https://127.0.0.1:${address.port}` };
}

async function createValidHttpClient(origin: string, ca: Buffer) {
  const [clientCertificate, clientPrivateKey] = await Promise.all([
    readFixture("credential-rotation-mtls-client.pem.b64"),
    readFixture("credential-rotation-mtls-client-key.pem.b64"),
  ]);
  return new CredentialRotationHelperHttpClient({
    resolveHelperOrigin: () => origin,
    caBundlePem: ca,
    backendClientCertificatePem: clientCertificate,
    backendClientPrivateKeyPem: clientPrivateKey,
    timeoutMs: 5_000,
  });
}

test("helper HTTP client sends immutable PSZH over TLS 1.3 mTLS and returns bounded raw PSZR bytes", async () => {
  const receipt = Buffer.from("PSZR-test-receipt", "ascii");
  const envelope = Buffer.from("PSZH-exact-envelope", "ascii");
  const seen: Array<{ url?: string; method?: string; headers: Record<string, string | string[] | undefined>; body: Buffer; authorized: boolean; sans?: string }> = [];
  const { server, ca, origin } = await createMutualTlsTestServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      const socket = request.socket as TLSSocket;
      seen.push({
        url: request.url, method: request.method, headers: request.headers,
        body: Buffer.concat(chunks), authorized: socket.authorized,
        sans: socket.getPeerCertificate(true).subjectaltname,
      });
      response.writeHead(200, { "Content-Type": RECEIPT_TYPE, "Cache-Control": "no-store" });
      response.end(receipt);
    });
  });
  try {
    const client = await createValidHttpClient(origin, ca);
    const actual = await client.performAction({
      operationId: FIXTURE_OPERATION_ID, serverInstanceId: FIXTURE_SERVER_ID,
      action: "process_fenced", envelope,
    });
    assert.deepEqual(actual, receipt);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, `/v1/credential-rotations/${FIXTURE_OPERATION_ID}/actions/process-fenced`);
    assert.equal(seen[0]?.method, "POST");
    assert.equal(seen[0]?.authorized, true);
    assert.match(seen[0]?.sans ?? "", /URI:spiffe:\/\/psz\/backend\/credential-rotation-worker/u);
    assert.equal(seen[0]?.headers["content-type"], ENVELOPE_TYPE);
    assert.equal(seen[0]?.headers.accept, RECEIPT_TYPE);
    assert.equal(seen[0]?.headers["cache-control"], "no-store");
    assert.deepEqual(seen[0]?.body, envelope);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("helper HTTP client rejects a helper URI SAN that names another server", async () => {
  const { server, ca, origin } = await createMutualTlsTestServer((_request, response) => {
    response.writeHead(200, { "Content-Type": RECEIPT_TYPE });
    response.end("must-not-be-read");
  });
  try {
    const client = await createValidHttpClient(origin, ca);
    await assert.rejects(
      () => client.performAction({
        operationId: FIXTURE_OPERATION_ID, serverInstanceId: "5f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10",
        action: "process_fenced", envelope: Buffer.from("PSZH"),
      }),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "tls_identity_rejected",
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("helper HTTP client rejects redirects, wrong media types and oversized PSZR bodies", async () => {
  let mode: "redirect" | "wrong-type" | "oversized" = "redirect";
  let requestCount = 0;
  const { server, ca, origin } = await createMutualTlsTestServer((request, response) => {
    requestCount++;
    request.resume();
    if (mode === "redirect") {
      response.writeHead(307, { Location: "https://example.invalid/redirect" });
      response.end();
    } else if (mode === "wrong-type") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    } else {
      response.writeHead(200, { "Content-Type": RECEIPT_TYPE });
      response.end(Buffer.alloc(2_049, 0x41));
    }
  });
  try {
    const client = await createValidHttpClient(origin, ca);
    const input = {
      operationId: FIXTURE_OPERATION_ID, serverInstanceId: FIXTURE_SERVER_ID,
      action: "secrets_staged" as const, envelope: Buffer.from("PSZH"),
    };
    await assert.rejects(() => client.performAction(input),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "helper_http_rejected" && error.httpStatus === 307);
    assert.equal(requestCount, 1, "the client must not follow redirects");

    mode = "wrong-type";
    await assert.rejects(() => client.performAction(input),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "invalid_helper_response");
    mode = "oversized";
    await assert.rejects(() => client.performAction(input),
      error => error instanceof CredentialRotationHelperTransportError &&
        error.code === "helper_response_too_large");
    assert.equal(requestCount, 3);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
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
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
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

function validMtlsConfig(origin: string, serverId = SERVER_ID) {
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
