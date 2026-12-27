import assert from "node:assert/strict";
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
