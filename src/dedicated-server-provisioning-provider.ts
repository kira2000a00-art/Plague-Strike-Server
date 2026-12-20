import type { ProvisioningSpec } from "./postgres-provider-provisioning-store.js";

export interface ProviderServerResource {
  providerServerId: string;
  metadata: Record<string, string>;
  spec: ProvisioningSpec;
  state: "creating" | "running" | "stopped" | "terminated" | "unknown";
}

export interface DedicatedServerProvisioningProvider {
  findServerByProvisioningOperationId(operationId: string, signal: AbortSignal): Promise<ProviderServerResource | null>;
  /**
   * MUST provide atomic idempotency for operationId across concurrent requests and retries.
   * Repeating the same key and immutable spec must return the same resource, never create a
   * second one. A provider adapter without this guarantee must fail closed before creation.
   * The provider must retain the idempotency record for at least the backend retry/recovery
   * horizon and reject reuse of the key with a different spec.
   */
  createServer(input: {
    idempotencyKey: string;
    operationId: string;
    spec: ProvisioningSpec;
    metadata: Record<string, string>;
    signal: AbortSignal;
  }): Promise<ProviderServerResource>;
  inspectServer(providerServerId: string, signal: AbortSignal): Promise<ProviderServerResource>;
}

export class ProviderProvisioningError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable = true) {
    if (!/^[a-z0-9_]{1,64}$/.test(code)) throw new TypeError("Invalid provider provisioning error code.");
    super(code);
    this.name = "ProviderProvisioningError";
    this.code = code;
    this.retryable = retryable;
  }
}

function sameSpec(left: ProvisioningSpec, right: ProvisioningSpec): boolean {
  return left.region === right.region && left.buildId === right.buildId &&
    left.gamePort === right.gamePort && left.maxPlayers === right.maxPlayers &&
    left.machineType === right.machineType && left.imageId === right.imageId;
}

/** Deterministic in-memory provider for tests; it performs no network or cloud operations. */
export class FakeDedicatedServerProvisioningProvider implements DedicatedServerProvisioningProvider {
  private readonly resources = new Map<string, ProviderServerResource>();
  private readonly operationIndex = new Map<string, string>();
  private sequence = 0;
  failAfterCreateOnce = false;
  duplicateLookupResults = false;

  async findServerByProvisioningOperationId(operationId: string, signal: AbortSignal): Promise<ProviderServerResource | null> {
    if (signal.aborted) throw new ProviderProvisioningError("provider_timeout");
    const id = this.operationIndex.get(operationId);
    if (!id) return null;
    const resource = this.resources.get(id);
    if (!resource) return null;
    if (this.duplicateLookupResults) throw new ProviderProvisioningError("provider_ambiguous_resource", false);
    return structuredClone(resource);
  }

  async createServer(input: {
    idempotencyKey: string; operationId: string; spec: ProvisioningSpec;
    metadata: Record<string, string>; signal: AbortSignal;
  }): Promise<ProviderServerResource> {
    if (input.signal.aborted) throw new ProviderProvisioningError("provider_timeout");
    if (input.idempotencyKey !== input.operationId ||
        input.metadata.psz_operation_id !== input.operationId ||
        input.metadata.psz_managed_by !== "plague-strike") {
      throw new ProviderProvisioningError("provider_invalid_idempotency_key", false);
    }
    const existing = this.operationIndex.get(input.operationId);
    if (existing) {
      const resource = this.resources.get(existing);
      if (!resource || !sameSpec(resource.spec, input.spec)) {
        throw new ProviderProvisioningError("provider_idempotency_conflict", false);
      }
      return structuredClone(resource);
    }
    this.sequence += 1;
    const providerServerId = "fake-provider-" + this.sequence;
    const resource: ProviderServerResource = {
      providerServerId,
      metadata: { ...input.metadata },
      spec: { ...input.spec },
      state: "running",
    };
    this.resources.set(providerServerId, resource);
    this.operationIndex.set(input.operationId, providerServerId);
    if (this.failAfterCreateOnce) {
      this.failAfterCreateOnce = false;
      throw new ProviderProvisioningError("provider_response_lost");
    }
    return structuredClone(resource);
  }

  async inspectServer(providerServerId: string, signal: AbortSignal): Promise<ProviderServerResource> {
    if (signal.aborted) throw new ProviderProvisioningError("provider_timeout");
    const resource = this.resources.get(providerServerId);
    if (!resource) throw new ProviderProvisioningError("provider_resource_not_found", false);
    return structuredClone(resource);
  }

  get resourceCount(): number { return this.resources.size; }

  corruptMetadata(providerServerId: string, key: string, value: string): void {
    const resource = this.resources.get(providerServerId);
    if (resource) resource.metadata[key] = value;
  }

  duplicateOperationResource(operationId: string): void {
    const originalId = this.operationIndex.get(operationId);
    const original = originalId ? this.resources.get(originalId) : undefined;
    if (!original) return;
    this.sequence += 1;
    const duplicateId = "fake-provider-" + this.sequence;
    this.resources.set(duplicateId, { ...structuredClone(original), providerServerId: duplicateId });
  }
}

export function validateProviderResource(input: {
  resource: ProviderServerResource;
  operationId: string;
  spec: ProvisioningSpec;
}): void {
  const { resource, operationId, spec } = input;
  if (!resource || typeof resource.providerServerId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(resource.providerServerId) ||
      resource.metadata?.psz_operation_id !== operationId ||
      resource.metadata?.psz_managed_by !== "plague-strike" ||
      !sameSpec(resource.spec, spec) ||
      !["creating", "running", "stopped"].includes(resource.state)) {
    throw new ProviderProvisioningError("provider_resource_mismatch", false);
  }
}
