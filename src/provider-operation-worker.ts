import type { ClaimedProviderOperation, PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";

export interface DedicatedServerProviderAdapter {
  /** Must be idempotent for a repeated operationId after worker crash or lease expiry. */
  terminateServer(input: {
    operationId: string;
    serverInstanceId: string;
    providerServerId: string;
    /** Adapter must enforce its own network timeout and honor this signal. */
    signal: AbortSignal;
  }): Promise<void>;
}

export class ProviderOperationError extends Error {
  readonly code: string;
  constructor(code: string) {
    if (!/^[a-z0-9_]{1,64}$/.test(code)) throw new TypeError("Invalid provider error code.");
    super(code);
    this.name = "ProviderOperationError";
    this.code = code;
  }
}

export interface ProviderOperationBatchResult {
  claimed: number;
  completed: number;
  retryScheduled: number;
  deadLettered: number;
  leaseLost: number;
}

function retryDelay(attempt: number): number {
  return Math.min(3600, 5 * (2 ** Math.min(Math.max(attempt - 1, 0), 10)));
}

function safeErrorCode(error: unknown): string {
  if (error instanceof ProviderOperationError) return error.code;
  return "provider_error";
}

/** Bound provider I/O even when an SDK ignores AbortSignal. Late rejection remains handled. */
async function awaitWithAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new ProviderOperationError("provider_timeout");
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new ProviderOperationError("provider_timeout"));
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

/** Executes leased outbox work. No database transaction is held during provider I/O. */
export async function processProviderOperationBatch(input: {
  store: Pick<PostgresProviderOperationStore, "claim" | "complete" | "fail">;
  provider: DedicatedServerProviderAdapter;
  workerId: string;
  limit?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  operationTimeoutMs?: number;
}): Promise<ProviderOperationBatchResult> {
  const operationTimeoutMs = input.operationTimeoutMs ?? 60_000;
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!Number.isSafeInteger(operationTimeoutMs) || operationTimeoutMs < 1_000 || operationTimeoutMs > 300_000 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < Math.ceil(operationTimeoutMs / 1_000) + 10 || leaseSeconds > 900) {
    throw new TypeError("Provider operation timeout and lease bounds are invalid.");
  }
  const operations: ClaimedProviderOperation[] = await input.store.claim({
    workerId: input.workerId,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    leaseSeconds,
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
  });
  const result: ProviderOperationBatchResult = {
    claimed: operations.length,
    completed: 0,
    retryScheduled: 0,
    deadLettered: 0,
    leaseLost: 0,
  };

  await Promise.all(operations.map(async operation => {
    const operationSignal = AbortSignal.timeout(operationTimeoutMs);
    try {
      if (operation.operationType !== "terminate_server") {
        throw new ProviderOperationError("unsupported_operation");
      }
      await awaitWithAbort(() => input.provider.terminateServer({
        operationId: operation.operationId,
        serverInstanceId: operation.serverInstanceId,
        providerServerId: operation.providerServerId,
        signal: operationSignal,
      }), operationSignal);
    } catch (error) {
      const failure = await input.store.fail({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        errorCode: operationSignal.aborted ? "provider_timeout" : safeErrorCode(error),
        retryDelaySeconds: retryDelay(operation.attempt),
        ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      }).catch(() => "lease_lost" as const);
      if (failure === "retry_scheduled") result.retryScheduled += 1;
      else if (failure === "dead_letter") result.deadLettered += 1;
      else result.leaseLost += 1;
      return;
    }

    try {
      if (await input.store.complete(operation.operationId, operation.leaseToken)) {
        result.completed += 1;
      } else {
        result.leaseLost += 1;
      }
    } catch {
      // Provider may already have completed. Let the lease expire; the same
      // operation ID will be retried and the adapter must reconcile idempotently.
      result.leaseLost += 1;
    }
  }));
  return result;
}
