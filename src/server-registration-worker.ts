import type { ClaimedServerRegistration, PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";

export class ServerRegistrationError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable = true) {
    if (!/^[a-z0-9_]{1,64}$/.test(code)) throw new TypeError("Invalid registration error code.");
    super(code);
    this.name = "ServerRegistrationError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface ServerRegistrationApi {
  registerServer(command: Omit<ClaimedServerRegistration, "attempt" | "leaseToken">, signal: AbortSignal): Promise<string>;
}

function retryDelay(attempt: number): number {
  return Math.min(3600, 5 * (2 ** Math.min(Math.max(attempt - 1, 0), 10)));
}

export async function processServerRegistrationBatch(input: {
  store: Pick<PostgresServerRegistrationStore, "claim" | "complete" | "fail">;
  api: ServerRegistrationApi;
  workerId: string;
  limit?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  operationTimeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ claimed: number; completed: number; retryScheduled: number; deadLettered: number; leaseLost: number }> {
  const timeoutMs = input.operationTimeoutMs ?? 30_000;
  const leaseSeconds = input.leaseSeconds ?? 90;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < Math.ceil(timeoutMs / 1000) + 10 || leaseSeconds > 900) {
    throw new TypeError("Registration worker timeout and lease bounds are invalid.");
  }
  const items = await input.store.claim({ workerId: input.workerId, limit: input.limit, leaseSeconds, maxAttempts: input.maxAttempts });
  const result = { claimed: items.length, completed: 0, retryScheduled: 0, deadLettered: 0, leaseLost: 0 };
  await Promise.all(items.map(async item => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = input.signal
      ? AbortSignal.any([input.signal, timeoutSignal])
      : timeoutSignal;
    try {
      const serverInstanceId = await input.api.registerServer({
        registrationRequestId: item.registrationRequestId,
        providerServerId: item.providerServerId,
        region: item.region,
        buildId: item.buildId,
        gamePort: item.gamePort,
        maxPlayers: item.maxPlayers,
        heartbeatToken: item.heartbeatToken,
        admissionCredential: item.admissionCredential,
      }, signal);
      if (await input.store.complete(item.registrationRequestId, item.leaseToken, serverInstanceId)) result.completed += 1;
      else result.leaseLost += 1;
    } catch (error) {
      const shuttingDown = input.signal?.aborted === true;
      const failure = error instanceof ServerRegistrationError
        ? error
        : new ServerRegistrationError(
          shuttingDown ? "registration_worker_shutdown" : signal.aborted ? "registration_timeout" : "registration_transport_error",
          true,
        );
      const outcome = await input.store.fail({
        registrationRequestId: item.registrationRequestId,
        leaseToken: item.leaseToken,
        errorCode: shuttingDown ? "registration_worker_shutdown" : signal.aborted ? "registration_timeout" : failure.code,
        // Shutdown is never a permanent registration failure: release the lease for retry.
        retryable: shuttingDown ? true : failure.retryable,
        retryDelaySeconds: retryDelay(item.attempt),
        ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      }).catch(() => "lease_lost" as const);
      if (outcome === "retry_scheduled") result.retryScheduled += 1;
      else if (outcome === "dead_letter") result.deadLettered += 1;
      else result.leaseLost += 1;
    }
  }));
  return result;
}
