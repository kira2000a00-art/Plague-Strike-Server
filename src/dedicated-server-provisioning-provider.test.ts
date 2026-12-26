import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderProvisioningError,
  validateProviderResource,
  type ProviderServerResource,
} from "./dedicated-server-provisioning-provider.js";

const operationId = "10000000-0000-4000-8000-000000000001";
const spec = {
  region: "europe" as const,
  buildId: "psz-test-build",
  gamePort: 27015,
  maxPlayers: 16,
  machineType: "test-small",
  imageId: "psz-test-image",
};

function validResource(): ProviderServerResource {
  return {
    providerServerId: "provider-instance-1001",
    metadata: {
      psz_managed_by: "plague-strike",
      psz_operation_id: operationId,
    },
    spec: { ...spec },
    state: "running",
  };
}

function assertRejected(resource: unknown): void {
  assert.throws(
    () => validateProviderResource({
      resource: resource as ProviderServerResource,
      operationId,
      spec,
    }),
    error => error instanceof ProviderProvisioningError &&
      error.code === "provider_resource_mismatch" &&
      error.retryable === false,
  );
}

test("provider resource validator accepts a structurally valid owned resource", () => {
  assert.equal(validateProviderResource({
    resource: validResource(),
    operationId,
    spec,
  }), undefined);
});

test("provider resource validator rejects null, arrays and primitive payloads without leaking TypeError", () => {
  for (const resource of [null, [], "resource", 42, false]) {
    assertRejected(resource);
  }
});

test("provider resource validator rejects malformed metadata and specification objects", () => {
  const noMetadata = validResource() as unknown as Record<string, unknown>;
  noMetadata.metadata = null;
  assertRejected(noMetadata);

  const arrayMetadata = validResource() as unknown as Record<string, unknown>;
  arrayMetadata.metadata = [];
  assertRejected(arrayMetadata);

  const noSpec = validResource() as unknown as Record<string, unknown>;
  noSpec.spec = null;
  assertRejected(noSpec);

  const arraySpec = validResource() as unknown as Record<string, unknown>;
  arraySpec.spec = [];
  assertRejected(arraySpec);
});

test("provider resource validator rejects foreign ownership, changed spec and unsafe state", () => {
  const foreign = validResource();
  foreign.metadata.psz_operation_id = "20000000-0000-4000-8000-000000000002";
  assertRejected(foreign);

  const changedSpec = validResource();
  changedSpec.spec.imageId = "untrusted-image";
  assertRejected(changedSpec);

  const terminated = validResource() as unknown as Record<string, unknown>;
  terminated.state = "terminated";
  assertRejected(terminated);

  const invalidId = validResource();
  invalidId.providerServerId = "../other-project";
  assertRejected(invalidId);
});
