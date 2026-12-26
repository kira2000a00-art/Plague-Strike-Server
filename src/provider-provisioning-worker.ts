import type { PostgresProviderProvisioningStore, ClaimedProvisioningOperation } from "./postgres-provider-provisioning-store.js";
import type { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import type { DedicatedServerProvisioningProvider, ProviderServerResource } from "./dedicated-server-provisioning-provider.js";
import { ProviderProvisioningError, validateProviderResource } from "./dedicated-server-provisioning-provider.js";

function retryDelay(attempt: number): number {
  return Math.min(3600, 5 * (2 ** Math.min(Math.max(attempt - 1, 0), 10)));
}

function safeError(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof ProviderProvisioningError) return { code: error.code, retryable: error.retryable };
  return { code: "provider_error", retryable: true };
}

/**
 * Stops waiting when the operation deadline or worker shutdown is reached.
 * The underlying adapter promise is deliberately not assumed cancellable:
 * callers must preserve uncertainty and reconcile external side effects by operation ID.
 */
async function awaitWithAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new ProviderProvisioningError("provider_timeout", true);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new ProviderProvisioningError("provider_timeout", true));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    let pending: Promise<T>;
    try { pending = operation(); }
    catch (error) { cleanup(); reject(error); return; }
    pending.then(
      value => { cleanup(); resolve(value); },
      error => { cleanup(); reject(error); },
    );
  });
}

async function processOne(input: {
  operation: ClaimedProvisioningOperation;
  provisioning: PostgresProviderProvisioningStore;
  registrations: PostgresServerRegistrationStore;
  provider: DedicatedServerProvisioningProvider;
  signal: AbortSignal;
  shutdownSignal?: AbortSignal;
  maxAttempts?: number;
}): Promise<"resource_saved" | "registration_queued" | "completed" | "deferred" | "failed" | "lease_lost"> {
  const { operation, provisioning, registrations, provider, signal } = input;
  const requireCurrentLease = async (): Promise<void> => {
    if (signal.aborted) throw new ProviderProvisioningError("provider_timeout", true);
    const owned = await provisioning.ownsLease({
      operationId: operation.operationId,
      leaseToken: operation.leaseToken,
    });
    if (!owned) throw new ProviderProvisioningError("provisioning_lease_lost", true);
  };
  try {
    if (operation.phase === "pending") {
      const metadata = {
        psz_managed_by: "plague-strike",
        psz_operation_id: operation.operationId,
      };
      await requireCurrentLease();
      // Persist uncertainty before lookup/create: after a lost response, an absent lookup is not proof.
      const marked = await provisioning.markResourceMayExist({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
      });
      if (!marked) return "lease_lost";
      const lookup: unknown = await awaitWithAbort(() => provider.findServerByProvisioningOperationId(operation.operationId, signal), signal);
      if (!lookup || typeof lookup !== "object") {
        throw new ProviderProvisioningError("provider_lookup_invalid", false);
      }
      let resource: ProviderServerResource;
      switch ((lookup as { status?: unknown }).status) {
        case "found": {
          const foundResource = (lookup as { resource?: unknown }).resource;
          try {
            validateProviderResource({
              resource: foundResource as Parameters<typeof validateProviderResource>[0]["resource"],
              operationId: operation.operationId,
              spec: operation.spec,
            });
          } catch {
            throw new ProviderProvisioningError("provider_lookup_invalid", false);
          }
          resource = foundResource as Parameters<typeof validateProviderResource>[0]["resource"];
          break;
        }
        case "confirmed_absent":
          await requireCurrentLease();
          resource = await awaitWithAbort(() => provider.createServer({
            idempotencyKey: operation.operationId,
            operationId: operation.operationId,
            spec: operation.spec,
            metadata,
            signal,
          }), signal);
          break;
        case "indeterminate":
          throw new ProviderProvisioningError("provider_lookup_indeterminate", true);
        default:
          throw new ProviderProvisioningError("provider_lookup_invalid", false);
      }
      validateProviderResource({ resource, operationId: operation.operationId, spec: operation.spec });
      await requireCurrentLease();
      const inspected = await awaitWithAbort(() => provider.inspectServer(resource.providerServerId, signal), signal);
      validateProviderResource({ resource: inspected, operationId: operation.operationId, spec: operation.spec });
      if (inspected.providerServerId !== resource.providerServerId) {
        throw new ProviderProvisioningError("provider_resource_identity_mismatch", false);
      }
      const saved = await provisioning.recordResource({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        providerServerId: inspected.providerServerId,
        providerMetadata: inspected.metadata,
      });
      return saved ? "resource_saved" : "lease_lost";
    }

    if (operation.phase === "resource_created") {
      const providerServerId = operation.providerServerId;
      if (!providerServerId) throw new ProviderProvisioningError("provider_resource_missing", false);
      await requireCurrentLease();
      const resource = await awaitWithAbort(() => provider.inspectServer(providerServerId, signal), signal);
      validateProviderResource({ resource, operationId: operation.operationId, spec: operation.spec });
      await requireCurrentLease();
      const registration = await registrations.enqueue({
        providerServerId: resource.providerServerId,
        region: operation.spec.region,
        buildId: operation.spec.buildId,
        gamePort: operation.spec.gamePort,
        maxPlayers: operation.spec.maxPlayers,
      });
      if (registration.status === "conflict") {
        throw new ProviderProvisioningError("registration_metadata_conflict", false);
      }
      const saved = await provisioning.recordRegistration({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        registrationRequestId: registration.registrationRequestId,
      });
      return saved ? "registration_queued" : "lease_lost";
    }

    if (operation.phase === "registration_pending") {
      if (!operation.registrationRequestId) throw new ProviderProvisioningError("registration_request_missing", false);
      await requireCurrentLease();
      const result = await registrations.getResult(operation.registrationRequestId);
      if (!result) throw new ProviderProvisioningError("registration_request_not_found", false);
      if (result.status === "completed" && result.serverInstanceId) {
        const completed = await provisioning.complete({
          operationId: operation.operationId,
          leaseToken: operation.leaseToken,
          serverInstanceId: result.serverInstanceId,
        });
        return completed ? "completed" : "lease_lost";
      }
      if (result.status === "dead_letter") {
        const requeued = await registrations.retryDeadLetter(operation.registrationRequestId, {
          operationId: operation.operationId,
          leaseToken: operation.leaseToken,
        });
        if (requeued !== "requeued") {
          throw new ProviderProvisioningError("registration_dead_letter", false);
        }
      }
      const deferred = await provisioning.defer({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        delaySeconds: 10,
      });
      return deferred ? "deferred" : "lease_lost";
    }

    throw new ProviderProvisioningError("unsupported_provisioning_phase", false);
  } catch (error) {
    // A graceful worker shutdown is not a provider failure and must not consume retry budget.
    // The uncertainty marker, if already set, remains durable for the next worker's lookup.
    if (input.shutdownSignal?.aborted) {
      const deferred = await provisioning.defer({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        delaySeconds: 1,
      }).catch(() => false);
      return deferred ? "deferred" : "lease_lost";
    }
    const failure = safeError(error);
    const outcome = await provisioning.fail({
      operationId: operation.operationId,
      leaseToken: operation.leaseToken,
      errorCode: signal.aborted ? "provider_timeout" : failure.code,
      retryable: signal.aborted ? true : failure.retryable,
      retryDelaySeconds: retryDelay(operation.attempt),
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    }).catch(() => "lease_lost" as const);
    return outcome === "lease_lost" ? "lease_lost" : "failed";
  }
}

export interface ProviderProvisioningBatchResult {
  claimed: number;
  resourcesSaved: number;
  registrationsQueued: number;
  completed: number;
  deferred: number;
  failed: number;
  leaseLost: number;
}

/** Runs only against the injected adapter; this module has no cloud SDK or network provider implementation. */
export async function processProviderProvisioningBatch(input: {
  provisioning: PostgresProviderProvisioningStore;
  registrations: PostgresServerRegistrationStore;
  provider: DedicatedServerProvisioningProvider;
  workerId: string;
  operationId?: string;
  limit?: number;
  leaseSeconds?: number;
  operationTimeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<ProviderProvisioningBatchResult> {
  const timeoutMs = input.operationTimeoutMs ?? 60_000;
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < Math.ceil(timeoutMs / 1000) + 10 || leaseSeconds > 900) {
    throw new TypeError("Provisioning worker timeout and lease bounds are invalid.");
  }
  const operations = await input.provisioning.claim({
    workerId: input.workerId,
    operationId: input.operationId,
    limit: input.limit,
    leaseSeconds,
    maxAttempts: input.maxAttempts,
  });
  const result: ProviderProvisioningBatchResult = {
    claimed: operations.length, resourcesSaved: 0, registrationsQueued: 0,
    completed: 0, deferred: 0, failed: 0, leaseLost: 0,
  };
  await Promise.all(operations.map(async operation => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = input.signal
      ? AbortSignal.any([input.signal, timeoutSignal])
      : timeoutSignal;
    const outcome = await processOne({
      operation, provisioning: input.provisioning, registrations: input.registrations,
      provider: input.provider, signal, shutdownSignal: input.signal, maxAttempts: input.maxAttempts,
    });
    if (outcome === "resource_saved") result.resourcesSaved += 1;
    else if (outcome === "registration_queued") result.registrationsQueued += 1;
    else if (outcome === "completed") result.completed += 1;
    else if (outcome === "deferred") result.deferred += 1;
    else if (outcome === "failed") result.failed += 1;
    else result.leaseLost += 1;
  }));
  return result;
}
