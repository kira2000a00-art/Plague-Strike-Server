/**
 * Contract for a trusted provider adapter.
 *
 * Implementations MUST provide durable, atomic idempotency for each supplied
 * idempotencyKey across concurrent requests and adapter/process restarts:
 * - the same key and same immutable request must return the original receipt;
 * - the same key with different request data must be rejected;
 * - a timeout or lost response must not cause the provider-side effect to run twice.
 *
 * The in-memory fake below is test-only and does not prove that a real provider
 * offers these guarantees. A production adapter must document the provider's
 * idempotency scope and retention period before it can be enabled.
 */
export interface DedicatedServerProcessBootstrapProvider {
  deliverProcessCredentials(input: {
    idempotencyKey: string;
    operationId: string;
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    heartbeatToken: string;
    admissionCredential: string;
    signal: AbortSignal;
  }): Promise<{ receiptId: string; processGeneration: number }>;
  startDedicatedServer(input: {
    idempotencyKey: string;
    operationId: string;
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    signal: AbortSignal;
  }): Promise<{ receiptId: string; processGeneration: number }>;
  inspectDedicatedServer(input: {
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    signal: AbortSignal;
  }): Promise<{ state: "starting" | "ready" | "failed" | "stopped"; processGeneration: number }>;
}

export class ProcessBootstrapProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, retryable = true) {
    if (!/^[a-z0-9_]{1,64}$/.test(code)) throw new TypeError("Invalid process bootstrap error code.");
    super(code);
    this.name = "ProcessBootstrapProviderError";
    this.code = code;
    this.retryable = retryable;
  }
}

interface DeliveredCredentials {
  operationId: string;
  heartbeatToken: string;
  admissionCredential: string;
  providerServerId: string;
  receiptId: string;
}

/** In-memory test adapter. It never performs network, VM or cloud operations. */
export class FakeDedicatedServerProcessBootstrapProvider implements DedicatedServerProcessBootstrapProvider {
  private readonly credentials = new Map<string, DeliveredCredentials>();
  private readonly starts = new Map<string, string>();
  private readonly states = new Map<string, "starting" | "ready" | "failed" | "stopped">();
  loseDeliveryResponseOnce = false;
  loseStartResponseOnce = false;

  async deliverProcessCredentials(input: {
    idempotencyKey: string;
    operationId: string;
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    heartbeatToken: string;
    admissionCredential: string;
    signal: AbortSignal;
  }): Promise<{ receiptId: string; processGeneration: number }> {
    if (input.signal.aborted) throw new ProcessBootstrapProviderError("bootstrap_timeout");
    if (!/^pszsrv_[A-Za-z0-9_-]{43}$/.test(input.heartbeatToken) ||
        !/^pszproc_[A-Za-z0-9_-]{43}$/.test(input.admissionCredential) ||
        !Number.isSafeInteger(input.processGeneration) || input.processGeneration < 1 ||
        input.idempotencyKey !== `${input.operationId}:secrets:${input.processGeneration}`) {
      throw new ProcessBootstrapProviderError("bootstrap_invalid_secret_delivery", false);
    }
    const key = `${input.serverInstanceId}:${input.processGeneration}`;
    const existing = this.credentials.get(key);
    if (existing) {
      if (existing.operationId !== input.operationId || existing.providerServerId !== input.providerServerId ||
          existing.heartbeatToken !== input.heartbeatToken ||
          existing.admissionCredential !== input.admissionCredential) {
        throw new ProcessBootstrapProviderError("bootstrap_secret_conflict", false);
      }
      return { receiptId: existing.receiptId, processGeneration: input.processGeneration };
    }
    const receiptId = `fake-secret-receipt:${input.operationId}:${input.processGeneration}`;
    this.credentials.set(key, {
      operationId: input.operationId,
      heartbeatToken: input.heartbeatToken,
      admissionCredential: input.admissionCredential,
      providerServerId: input.providerServerId,
      receiptId,
    });
    if (this.loseDeliveryResponseOnce) {
      this.loseDeliveryResponseOnce = false;
      throw new ProcessBootstrapProviderError("bootstrap_delivery_response_lost");
    }
    return { receiptId, processGeneration: input.processGeneration };
  }

  async startDedicatedServer(input: {
    idempotencyKey: string;
    operationId: string;
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    signal: AbortSignal;
  }): Promise<{ receiptId: string; processGeneration: number }> {
    if (input.signal.aborted) throw new ProcessBootstrapProviderError("bootstrap_timeout");
    if (input.idempotencyKey !== `${input.operationId}:start:${input.processGeneration}`) {
      throw new ProcessBootstrapProviderError("bootstrap_invalid_start_key", false);
    }
    const key = `${input.serverInstanceId}:${input.processGeneration}`;
    const credentials = this.credentials.get(key);
    if (!credentials || credentials.operationId !== input.operationId || credentials.providerServerId !== input.providerServerId) {
      throw new ProcessBootstrapProviderError("bootstrap_secrets_not_delivered", false);
    }
    const existing = this.starts.get(key);
    if (existing) return { receiptId: existing, processGeneration: input.processGeneration };
    const receiptId = `fake-start-receipt:${input.operationId}:${input.processGeneration}`;
    this.starts.set(key, receiptId);
    this.states.set(key, "starting");
    if (this.loseStartResponseOnce) {
      this.loseStartResponseOnce = false;
      throw new ProcessBootstrapProviderError("bootstrap_start_response_lost");
    }
    return { receiptId, processGeneration: input.processGeneration };
  }

  async inspectDedicatedServer(input: {
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    signal: AbortSignal;
  }): Promise<{ state: "starting" | "ready" | "failed" | "stopped"; processGeneration: number }> {
    if (input.signal.aborted) throw new ProcessBootstrapProviderError("bootstrap_timeout");
    const key = `${input.serverInstanceId}:${input.processGeneration}`;
    const credentials = this.credentials.get(key);
    if (!credentials || credentials.providerServerId !== input.providerServerId) {
      throw new ProcessBootstrapProviderError("bootstrap_provider_resource_mismatch", false);
    }
    return {
      state: this.states.get(key) ?? "stopped",
      processGeneration: input.processGeneration,
    };
  }

  setProcessState(serverInstanceId: string, processGeneration: number, state: "starting" | "ready" | "failed" | "stopped"): void {
    this.states.set(`${serverInstanceId}:${processGeneration}`, state);
  }

  getDeliveredCredentials(serverInstanceId: string, processGeneration: number): {
    heartbeatToken: string;
    admissionCredential: string;
  } | null {
    const value = this.credentials.get(`${serverInstanceId}:${processGeneration}`);
    return value ? { heartbeatToken: value.heartbeatToken, admissionCredential: value.admissionCredential } : null;
  }
}

export function validateBootstrapReceipt(input: {
  receipt: { receiptId: string; processGeneration: number };
  expectedGeneration: number;
}): void {
  if (!input.receipt || typeof input.receipt.receiptId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,256}$/.test(input.receipt.receiptId) ||
      input.receipt.processGeneration !== input.expectedGeneration) {
    throw new ProcessBootstrapProviderError("bootstrap_receipt_mismatch", false);
  }
}
