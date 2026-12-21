import type { ProvisioningSpec } from "./postgres-provider-provisioning-store.js";

export interface ProviderServerResource {
  providerServerId: string;
  metadata: Record<string, string>;
  spec: ProvisioningSpec;
  state: "creating" | "running" | "stopped" | "terminated" | "unknown";
}

export type ProviderProvisioningLookupResult =
  | { status: "found"; resource: ProviderServerResource }
  | { status: "authoritatively_absent"; absenceConfirmationId: string };

export interface DedicatedServerProvisioningProvider {
  /**
   * "authoritatively_absent" is permitted only when the provider guarantees
   * that no resource with this operation ID exists. Unknown, timed-out,
   * eventually-consistent, rate-limited, and generic not-found responses
   * must reject with ProviderProvisioningError instead.
   */
  findServerByProvisioningOperationId(
    operationId: string,
    signal: AbortSignal,
  ): Promise<ProviderProvisioningLookupResult>;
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

  async findServerByProvisioningOperationId(
    operationId: string,
    signal: AbortSignal,
  ): Promise<ProviderProvisioningLookupResult> {
    if (signal.aborted) throw new ProviderProvisioningError("provider_timeout");
    const id = this.operationIndex.get(operationId);
    if (!id) {
      return {
        status: "authoritatively_absent",
        absenceConfirmationId: "fake-absence-" + operationId,
      };
    }
    const resource = this.resources.get(id);
    if (!resource) throw new ProviderProvisioningError("provider_lookup_inconsistent");
    if (this.duplicateLookupResults) throw new ProviderProvisioningError("provider_ambiguous_resource", false);
    return { status: "found", resource: structuredClone(resource) };
  }

  async createServer(input: {
    idempotencyKey: string; operationId: string; spec: ProvisioningSpec;
    metadata: Record<string, string>; signal: AbortSignal;
  }): Promise<ProviderServerResource> {
    if (input.signal.aborted) throw new ProviderProvisioningError("provider_timeout");
    const existing = this.operationIndex.get(input.operationId);
    if (existing) {
      const resource = this.resources.get(existing);
      if (!resource || !sameSpec(resource.spec, input.spec)) {
        throw new ProviderProvisioningError("provider_idempotency_conflict", false);
      }
      return structuredClone(resource);
    }
    if (input.idempotencyKey !== input.operationId ||
        input.metadata.psz_operation_id !== input.operationId) {
      throw new ProviderProvisioningError("provider_invalid_idempotency_key", false);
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

  setResourceState(providerServerId: string, state: ProviderServerResource["state"]): void {
    const resource = this.resources.get(providerServerId);
    if (resource) resource.state = state;
  }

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
