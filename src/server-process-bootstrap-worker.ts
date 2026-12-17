import type { PostgresServerProcessBootstrapStore, ClaimedProcessBootstrapOperation } from "./postgres-server-process-bootstrap-store.js";
import type { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import type { DedicatedServerProcessBootstrapProvider } from "./dedicated-server-process-bootstrap-provider.js";
import { ProcessBootstrapProviderError, validateBootstrapReceipt } from "./dedicated-server-process-bootstrap-provider.js";

function retryDelay(attempt: number): number {
  return Math.min(3600, 5 * (2 ** Math.min(Math.max(attempt - 1, 0), 10)));
}

function safeError(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof ProcessBootstrapProviderError) return { code: error.code, retryable: error.retryable };
  return { code: "bootstrap_error", retryable: true };
}

async function awaitWithAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new ProcessBootstrapProviderError("bootstrap_timeout", true);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new ProcessBootstrapProviderError("bootstrap_timeout", true));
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
  operation: ClaimedProcessBootstrapOperation;
  bootstrap: PostgresServerProcessBootstrapStore;
  registrations: PostgresServerRegistrationStore;
  provider: DedicatedServerProcessBootstrapProvider;
  signal: AbortSignal;
  shutdownSignal?: AbortSignal;
  maxAttempts?: number;
}): Promise<"secrets_delivered" | "start_requested" | "ready" | "deferred" | "failed" | "lease_lost"> {
  const { operation, bootstrap, registrations, provider, signal } = input;
  try {
    if (operation.phase === "pending") {
      const material = await registrations.getBootstrapMaterial({
        registrationRequestId: operation.registrationRequestId,
        serverInstanceId: operation.serverInstanceId,
        processGeneration: operation.processGeneration,
      });
      if (!material || material.providerServerId !== operation.providerServerId) {
        throw new ProcessBootstrapProviderError("bootstrap_credentials_unavailable", false);
      }
      const receipt = await awaitWithAbort(() => provider.deliverProcessCredentials({
        idempotencyKey: `${operation.operationId}:secrets:${operation.processGeneration}`,
        operationId: operation.operationId,
        providerServerId: operation.providerServerId,
        serverInstanceId: operation.serverInstanceId,
        processGeneration: operation.processGeneration,
        heartbeatToken: material.heartbeatToken,
        admissionCredential: material.admissionCredential,
        signal,
      }), signal);
      validateBootstrapReceipt({ receipt, expectedGeneration: operation.processGeneration });
      const saved = await bootstrap.recordSecretsDelivered({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        receiptId: receipt.receiptId,
        processGeneration: operation.processGeneration,
      });
      return saved ? "secrets_delivered" : "lease_lost";
    }

    if (operation.phase === "secrets_delivered") {
      const receipt = await awaitWithAbort(() => provider.startDedicatedServer({
        idempotencyKey: `${operation.operationId}:start:${operation.processGeneration}`,
        operationId: operation.operationId,
        providerServerId: operation.providerServerId,
        serverInstanceId: operation.serverInstanceId,
        processGeneration: operation.processGeneration,
        signal,
      }), signal);
      validateBootstrapReceipt({ receipt, expectedGeneration: operation.processGeneration });
      const saved = await bootstrap.recordStartRequested({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        receiptId: receipt.receiptId,
        processGeneration: operation.processGeneration,
      });
      return saved ? "start_requested" : "lease_lost";
    }

    if (operation.phase === "start_requested") {
      const process = await awaitWithAbort(() => provider.inspectDedicatedServer({
        providerServerId: operation.providerServerId,
        serverInstanceId: operation.serverInstanceId,
        processGeneration: operation.processGeneration,
        signal,
      }), signal);
      if (process.processGeneration !== operation.processGeneration) {
        throw new ProcessBootstrapProviderError("bootstrap_process_generation_mismatch", false);
      }
      if (process.state === "failed" || process.state === "stopped") {
        throw new ProcessBootstrapProviderError("bootstrap_process_not_running", false);
      }
      if (process.state !== "ready") {
        const deferred = await bootstrap.defer({
          operationId: operation.operationId,
          leaseToken: operation.leaseToken,
          delaySeconds: 5,
        });
        return deferred ? "deferred" : "lease_lost";
      }
      const ready = await bootstrap.markReady({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
      });
      if (ready) return "ready";
      const deferred = await bootstrap.defer({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        delaySeconds: 5,
      });
      return deferred ? "deferred" : "lease_lost";
    }

    throw new ProcessBootstrapProviderError("unsupported_bootstrap_phase", false);
  } catch (error) {
    // Graceful shutdown is not a provider failure and must not consume retry budget.
    if (input.shutdownSignal?.aborted) {
      const deferred = await bootstrap.defer({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        delaySeconds: 1,
      }).catch(() => false);
      return deferred ? "deferred" : "lease_lost";
    }
    const failure = safeError(error);
    const outcome = await bootstrap.fail({
      operationId: operation.operationId,
      leaseToken: operation.leaseToken,
      errorCode: signal.aborted ? "bootstrap_timeout" : failure.code,
      retryable: signal.aborted ? true : failure.retryable,
      retryDelaySeconds: retryDelay(operation.attempt),
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    }).catch(() => "lease_lost" as const);
    return outcome === "lease_lost" ? "lease_lost" : "failed";
  }
}

export interface ProcessBootstrapBatchResult {
  enqueued: number;
  claimed: number;
  secretsDelivered: number;
  startsRequested: number;
  ready: number;
  deferred: number;
  failed: number;
  leaseLost: number;
}

/** Uses only the injected trusted adapter; this module has no provider SDK. */
export async function processServerProcessBootstrapBatch(input: {
  bootstrap: PostgresServerProcessBootstrapStore;
  registrations: PostgresServerRegistrationStore;
  provider: DedicatedServerProcessBootstrapProvider;
  workerId: string;
  operationId?: string;
  limit?: number;
  leaseSeconds?: number;
  operationTimeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<ProcessBootstrapBatchResult> {
  const timeoutMs = input.operationTimeoutMs ?? 60_000;
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < Math.ceil(timeoutMs / 1000) + 10 || leaseSeconds > 900) {
    throw new TypeError("Process bootstrap worker timeout and lease bounds are invalid.");
  }
  const enqueued = input.operationId === undefined
    ? await input.bootstrap.enqueueCompletedProvisioning(input.limit ?? 5)
    : 0;
  const operations = await input.bootstrap.claim({
    workerId: input.workerId,
    operationId: input.operationId,
    limit: input.limit,
    leaseSeconds,
    maxAttempts: input.maxAttempts,
  });
  const result: ProcessBootstrapBatchResult = {
    enqueued, claimed: operations.length, secretsDelivered: 0, startsRequested: 0,
    ready: 0, deferred: 0, failed: 0, leaseLost: 0,
  };
  await Promise.all(operations.map(async operation => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
    const outcome = await processOne({
      operation, bootstrap: input.bootstrap, registrations: input.registrations,
      provider: input.provider, signal, shutdownSignal: input.signal, maxAttempts: input.maxAttempts,
    });
    if (outcome === "secrets_delivered") result.secretsDelivered += 1;
    else if (outcome === "start_requested") result.startsRequested += 1;
    else if (outcome === "ready") result.ready += 1;
    else if (outcome === "deferred") result.deferred += 1;
    else if (outcome === "failed") result.failed += 1;
    else result.leaseLost += 1;
  }));
  return result;
}
