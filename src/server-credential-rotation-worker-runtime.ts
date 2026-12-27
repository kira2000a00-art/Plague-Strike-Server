import { setTimeout as sleep } from "node:timers/promises";
import type { PostgresServerCredentialRotationWorkerStore } from "./postgres-server-credential-rotation-worker-store.js";
import { processCredentialRotationRequestBatch } from "./server-credential-rotation-worker.js";

export interface CredentialRotationWorkerConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  maxAttempts: number;
}

export async function runCredentialRotationWorker(input: {
  store: PostgresServerCredentialRotationWorkerStore;
  operationalKek: Uint8Array;
  encryptionKeyId: string;
  config: CredentialRotationWorkerConfig;
  signal: AbortSignal;
  log?: (entry: Record<string, string | number>) => void;
}): Promise<void> {
  const config = input.config;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.workerId) ||
      !Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 50 ||
      !Number.isSafeInteger(config.leaseSeconds) || config.leaseSeconds < 15 || config.leaseSeconds > 900 ||
      !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100 ||
      !(input.operationalKek instanceof Uint8Array) || input.operationalKek.byteLength !== 32 ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(input.encryptionKeyId)) {
    throw new TypeError("Credential rotation worker configuration is invalid.");
  }
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\\n"));
  log({ event: "credential_rotation_worker_started", workerId: config.workerId });
  let failures = 0;
  try {
    while (!input.signal.aborted) {
      try {
        const result = await processCredentialRotationRequestBatch({
          store: input.store,
          workerId: config.workerId,
          operationalKek: input.operationalKek,
          encryptionKeyId: input.encryptionKeyId,
          limit: config.batchSize,
          leaseSeconds: config.leaseSeconds,
          maxAttempts: config.maxAttempts,
        });
        failures = 0;
        if (result.claimed > 0) {
          log({ event: "credential_rotation_worker_batch", workerId: config.workerId, ...result });
        }
        if (!input.signal.aborted) {
          try { await sleep(config.pollIntervalMs, undefined, { signal: input.signal }); }
          catch (error) { if (!input.signal.aborted) throw error; }
        }
      } catch {
        failures += 1;
        log({
          event: "credential_rotation_worker_cycle_failed",
          workerId: config.workerId,
          errorCode: "credential_rotation_worker_cycle_failed",
          consecutiveFailures: failures,
        });
        if (!input.signal.aborted) {
          try { await sleep(Math.min(60_000, config.pollIntervalMs * (2 ** Math.min(failures, 5))), undefined, { signal: input.signal }); }
          catch (error) { if (!input.signal.aborted) throw error; }
        }
      }
    }
  } finally {
    log({ event: "credential_rotation_worker_stopped", workerId: config.workerId });
  }
}
