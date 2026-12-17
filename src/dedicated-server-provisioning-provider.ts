import type { ProvisioningSpec } from "./postgres-provider-provisioning-store.js";

export interface ProviderServerResource {
  providerServerId: string;
  metadata: Record<string, string>;
  spec: ProvisioningSpec;
  state: "creating" | "running" | "stopped" | "terminated" | "unknown";
}

export type ProviderOperationLookup =
  | { status: "found"; resource: ProviderServerResource }
  | { status: "confirmed_absent" }
  | { status: "indeterminate" };

export interface DedicatedServerProvisioningProvider {
  findServerByProvisioningOperationId(operationId: string, signal: AbortSignal): Promise<ProviderOperationLookup>;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

  async findServerByProvisioningOperationId(operationId: string, signal: AbortSignal): Promise<ProviderOperationLookup> {
    if (signal.aborted) throw new ProviderProvisioningError("provider_timeout");
    // Match the operation tag independently of ownership metadata. A resource with
    // a tampered/foreign owner tag is still a collision and must not be hidden.
    const matches = [...this.resources.values()].filter(
      resource => resource.metadata.psz_operation_id === operationId,
    );
    if (matches.length > 1 || this.duplicateLookupResults) return { status: "indeterminate" };
    if (matches.length === 0) {
      return this.operationIndex.has(operationId)
        ? { status: "indeterminate" }
        : { status: "confirmed_absent" };
    }
    return { status: "found", resource: structuredClone(matches[0]!) };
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
  const resource: unknown = input.resource;
  if (!isRecord(resource) ||
      typeof resource.providerServerId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(resource.providerServerId) ||
      !isRecord(resource.metadata) ||
      resource.metadata.psz_operation_id !== input.operationId ||
      resource.metadata.psz_managed_by !== "plague-strike" ||
      !isRecord(resource.spec) ||
      !sameSpec(resource.spec as unknown as ProvisioningSpec, input.spec) ||
      typeof resource.state !== "string" ||
      !["creating", "running", "stopped"].includes(resource.state)) {
    throw new ProviderProvisioningError("provider_resource_mismatch", false);
  }
}
