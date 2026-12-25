import type { ClaimedProviderOperation, PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";

export interface DedicatedServerProviderAdapter {
  /** Must be idempotent for a repeated operationId after worker crash or lease expiry. */
  terminateServer(input: {
    operationId: string;
    serverInstanceId: string;
    providerServerId: string;
    /** Adapter must enforce its own network timeout and honor this signal. */
    signal: AbortSignal;
  }): Promise<ProviderTerminationConfirmation>;
}

export interface ProviderTerminationConfirmation {
  /** State returned by an authoritative provider resource lookup/action. */
  status: "terminated" | "already_absent";
  /** Provider operation or resource-state reference, not a raw response body. */
  confirmationId: string;
}

function isProviderTerminationConfirmation(value: unknown): value is ProviderTerminationConfirmation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.status === "terminated" || candidate.status === "already_absent") &&
    typeof candidate.confirmationId === "string" &&
    candidate.confirmationId.length >= 1 && candidate.confirmationId.length <= 256 &&
    /^[A-Za-z0-9._:/-]+$/.test(candidate.confirmationId);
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

/** Enforce the operation deadline even if an adapter ignores AbortSignal. */
function awaitWithAbort<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<T>;
  try {
    pending = operationWithSignal(operation, controller.signal);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = () => finish(() => reject(new ProviderOperationError("provider_timeout")));
    controller.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => controller.abort(), timeoutMs);
    pending.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    );
  });
}

function operationWithSignal<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  return operation(signal);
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
  });
  const result: ProviderOperationBatchResult = {
    claimed: operations.length,
    completed: 0,
    retryScheduled: 0,
    deadLettered: 0,
    leaseLost: 0,
  };

  await Promise.all(operations.map(async operation => {
    let operationTimedOut = false;
    let confirmation: ProviderTerminationConfirmation;
    try {
      if (operation.operationType !== "terminate_server") {
        throw new ProviderOperationError("unsupported_operation");
      }
      const providerResult: unknown = await awaitWithAbort(
        signal => input.provider.terminateServer({
          operationId: operation.operationId,
          serverInstanceId: operation.serverInstanceId,
          providerServerId: operation.providerServerId,
          signal,
        }),
        operationTimeoutMs,
      );
      if (!isProviderTerminationConfirmation(providerResult)) {
        throw new ProviderOperationError("provider_confirmation_invalid");
      }
      confirmation = providerResult;
    } catch (error) {
      const failure = await input.store.fail({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        errorCode: error instanceof ProviderOperationError && error.code === "provider_timeout" ? "provider_timeout" : safeErrorCode(error),
        retryDelaySeconds: retryDelay(operation.attempt),
        ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      }).catch(() => "lease_lost" as const);
      if (failure === "retry_scheduled") result.retryScheduled += 1;
      else if (failure === "dead_letter") result.deadLettered += 1;
      else result.leaseLost += 1;
      return;
    }

    try {
      if (await input.store.complete(operation.operationId, operation.leaseToken, confirmation)) {
        result.completed += 1;
      } else {
        result.leaseLost += 1;
      }
    } catch {
      // The provider may have completed. Leave the lease for idempotent reconciliation.
      result.leaseLost += 1;
    }
  }));
  return result;
}
