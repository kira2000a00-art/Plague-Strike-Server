import type { ClaimedProviderOperation, PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";

export interface DedicatedServerProviderAdapter {
  /** Must be idempotent for a repeated operationId after worker crash or lease expiry. */
  terminateServer(input: {
    operationId: string;
    serverInstanceId: string;
    providerServerId: string;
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

/** Executes leased outbox work. No database transaction is held during provider I/O. */
export async function processProviderOperationBatch(input: {
  store: Pick<PostgresProviderOperationStore, "claim" | "complete" | "fail">;
  provider: DedicatedServerProviderAdapter;
  workerId: string;
  limit?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
}): Promise<ProviderOperationBatchResult> {
  const operations: ClaimedProviderOperation[] = await input.store.claim({
    workerId: input.workerId,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(input.leaseSeconds === undefined ? {} : { leaseSeconds: input.leaseSeconds }),
  });
  const result: ProviderOperationBatchResult = {
    claimed: operations.length,
    completed: 0,
    retryScheduled: 0,
    deadLettered: 0,
    leaseLost: 0,
  };
  for (const operation of operations) {
    try {
      if (operation.operationType !== "terminate_server") {
        throw new ProviderOperationError("unsupported_operation");
      }
      await input.provider.terminateServer({
        operationId: operation.operationId,
        serverInstanceId: operation.serverInstanceId,
        providerServerId: operation.providerServerId,
      });
    } catch (error) {
      const failure = await input.store.fail({
        operationId: operation.operationId,
        leaseToken: operation.leaseToken,
        errorCode: safeErrorCode(error),
        retryDelaySeconds: retryDelay(operation.attempt),
        ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      });
      if (failure === "retry_scheduled") result.retryScheduled += 1;
      else if (failure === "dead_letter") result.deadLettered += 1;
      else result.leaseLost += 1;
      continue;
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
  }
  return result;
}
