import assert from "node:assert/strict";
import test from "node:test";
import {
  FakeDedicatedServerProvisioningProvider,
  ProviderProvisioningError,
} from "./dedicated-server-provisioning-provider.js";

const operationId = "20000000-0000-4000-8000-000000000002";
const spec = {
  region: "europe" as const,
  buildId: "psz-test-build",
  gamePort: 27015,
  maxPlayers: 16,
  machineType: "test-small",
  imageId: "psz-test-image",
};
const metadata = {
  psz_managed_by: "plague-strike",
  psz_operation_id: operationId,
};

test("provider create replay with the same operation key and spec returns one resource", async () => {
  const provider = new FakeDedicatedServerProvisioningProvider();
  const signal = new AbortController().signal;
  const first = await provider.createServer({
    idempotencyKey: operationId, operationId, spec, metadata, signal,
  });
  const replay = await provider.createServer({
    idempotencyKey: operationId, operationId, spec, metadata, signal,
  });
  assert.equal(replay.providerServerId, first.providerServerId);
  assert.equal(provider.resourceCount, 1);
});

test("provider create rejects invalid idempotency metadata even when operation already exists", async () => {
  const provider = new FakeDedicatedServerProvisioningProvider();
  const signal = new AbortController().signal;
  await provider.createServer({
    idempotencyKey: operationId, operationId, spec, metadata, signal,
  });
  await assert.rejects(
    provider.createServer({
      idempotencyKey: "30000000-0000-4000-8000-000000000003",
      operationId, spec, metadata, signal,
    }),
    (error: unknown) => error instanceof ProviderProvisioningError &&
      error.code === "provider_invalid_idempotency_key",
  );
  await assert.rejects(
    provider.createServer({
      idempotencyKey: operationId, operationId, spec,
      metadata: { ...metadata, psz_managed_by: "untrusted" }, signal,
    }),
    (error: unknown) => error instanceof ProviderProvisioningError &&
      error.code === "provider_invalid_idempotency_key",
  );
  assert.equal(provider.resourceCount, 1);
});

test("provider create rejects reuse of an idempotency key with a different immutable spec", async () => {
  const provider = new FakeDedicatedServerProvisioningProvider();
  const signal = new AbortController().signal;
  await provider.createServer({
    idempotencyKey: operationId, operationId, spec, metadata, signal,
  });
  await assert.rejects(
    provider.createServer({
      idempotencyKey: operationId, operationId,
      spec: { ...spec, maxPlayers: 24 }, metadata, signal,
    }),
    (error: unknown) => error instanceof ProviderProvisioningError &&
      error.code === "provider_idempotency_conflict",
  );
  assert.equal(provider.resourceCount, 1);
});
