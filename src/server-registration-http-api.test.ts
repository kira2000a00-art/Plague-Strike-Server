import assert from "node:assert/strict";
import test from "node:test";
import { createServiceRequestAuthenticator } from "./service-request-auth.js";
import { createServerRegistrationHttpApi } from "./server-registration-http-api.js";

const command = {
  registrationRequestId: "30000000-0000-4000-8000-000000000003",
  providerServerId: "provider-http-test",
  region: "europe" as const,
  buildId: "psz-test",
  gamePort: 27015,
  maxPlayers: 16,
  heartbeatToken: "pszsrv_" + "H".repeat(43),
  admissionCredential: "pszproc_" + "A".repeat(43),
};
const serverId = "50000000-0000-4000-8000-000000000005";
const secret = "service-secret-that-is-at-least-thirty-two-bytes";
const keyId = "orchestrator-test";

test("HTTP registration adapter signs the exact request and validates recovered credentials", async () => {
  const authenticator = createServiceRequestAuthenticator({
    keys: { [keyId]: { secret, principalId: "test-orchestrator", permissions: ["server:register"] } },
    nonceStore: { async claim() { return true; } },
    now: () => Math.floor(Date.now() / 1000),
  });
  const api = createServerRegistrationHttpApi({
    apiOrigin: "https://api.example.test",
    keyId,
    secret,
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      const body = String(init?.body ?? "");
      const auth = await authenticator.authenticate({
        method: String(init?.method),
        path: url.pathname,
        body,
        headers: {
          keyId: String(new Headers(init?.headers).get("x-psz-service-key-id")),
          timestamp: String(new Headers(init?.headers).get("x-psz-service-timestamp")),
          nonce: String(new Headers(init?.headers).get("x-psz-service-nonce")),
          signature: String(new Headers(init?.headers).get("x-psz-service-signature")),
        },
      }, "server:register");
      assert.equal(auth.status, "authenticated");
      assert.deepEqual(JSON.parse(body), command);
      return Response.json({
        serverInstanceId: serverId,
        processGeneration: 1,
        status: "provisioning",
        heartbeatToken: command.heartbeatToken,
        admissionCredential: command.admissionCredential,
      }, { status: 201, headers: { "cache-control": "no-store" } });
    },
  });
  assert.equal(await api.registerServer(command, AbortSignal.timeout(5_000)), serverId);
});

test("HTTP registration adapter accepts the same credentials when the server has already advanced to ready", async () => {
  const api = createServerRegistrationHttpApi({
    apiOrigin: "https://api.example.test", keyId, secret,
    fetcher: async () => Response.json({
      serverInstanceId: serverId, processGeneration: 1, status: "ready",
      heartbeatToken: command.heartbeatToken, admissionCredential: command.admissionCredential,
    }, { status: 200, headers: { "cache-control": "no-store" } }),
  });
  assert.equal(await api.registerServer(command, AbortSignal.timeout(5_000)), serverId);
});

test("HTTP registration adapter rejects credential mismatch and classifies conflict as permanent", async () => {
  const mismatch = createServerRegistrationHttpApi({
    apiOrigin: "https://api.example.test", keyId, secret,
    fetcher: async () => Response.json({
      serverInstanceId: serverId, processGeneration: 1, status: "provisioning",
      heartbeatToken: "pszsrv_" + "X".repeat(43), admissionCredential: command.admissionCredential,
    }, { status: 200, headers: { "cache-control": "no-store" } }),
  });
  await assert.rejects(
    mismatch.registerServer(command, AbortSignal.timeout(5_000)),
    /registration_response_mismatch/,
  );
  const conflict = createServerRegistrationHttpApi({
    apiOrigin: "https://api.example.test", keyId, secret,
    fetcher: async () => Response.json({ error: "REGISTRATION_CONFLICT" }, { status: 409, headers: { "cache-control": "no-store" } }),
  });
  await assert.rejects(
    conflict.registerServer(command, AbortSignal.timeout(5_000)),
    error => error instanceof Error && (error as Error & { retryable?: boolean }).retryable === false,
  );
});
