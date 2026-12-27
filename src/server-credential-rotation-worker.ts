import { createAdmissionCredentialCandidate, protectCredentialCandidate } from "./server-credential-rotation-protector.js";
import type { PostgresServerCredentialRotationWorkerStore } from "./postgres-server-credential-rotation-worker-store.js";

function retryDelay(attempt: number): number {
  return Math.min(3600, 5 * (2 ** Math.min(Math.max(attempt - 1, 0), 10)));
}

export interface CredentialRotationWorkerBatchResult {
  claimed: number;
  accepted: number;
  rejected: number;
  deferred: number;
  deadLettered: number;
  leaseLost: number;
  failed: number;
}

/**
 * Converts durable inbox intent into an immutable encrypted operation.
 * This worker performs no process fencing, helper calls, or registry generation changes.
 */
export async function processCredentialRotationRequestBatch(input: {
  store: Pick<PostgresServerCredentialRotationWorkerStore, "claim" | "handoff" | "fail">;
  workerId: string;
  operationalKek: Uint8Array;
  encryptionKeyId: string;
  limit?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
}): Promise<CredentialRotationWorkerBatchResult> {
  const limit = input.limit ?? 5;
  const leaseSeconds = input.leaseSeconds ?? 120;
  const maxAttempts = input.maxAttempts ?? 12;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.workerId) ||
      !(input.operationalKek instanceof Uint8Array) || input.operationalKek.byteLength !== 32 ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(input.encryptionKeyId) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 900 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
    throw new TypeError("Credential rotation worker configuration is invalid.");
  }

  const requests = await input.store.claim({ workerId: input.workerId, limit, leaseSeconds, maxAttempts });
  const result: CredentialRotationWorkerBatchResult = {
    claimed: requests.length, accepted: 0, rejected: 0, deferred: 0,
    deadLettered: 0, leaseLost: 0, failed: 0,
  };

  await Promise.all(requests.map(async request => {
    try {
      const targetGeneration = request.expectedProcessGeneration + 1;
      const candidate = createAdmissionCredentialCandidate();
      const protectedMaterial = protectCredentialCandidate({
        credential: candidate,
        operationId: request.operationId,
        serverInstanceId: request.serverInstanceId,
        targetGeneration,
        operationalKek: input.operationalKek,
      });
      const outcome = await input.store.handoff({
        request,
        material: {
          ...protectedMaterial,
          encryptionKeyId: input.encryptionKeyId,
          encryptionVersion: 1,
        },
        retryDelaySeconds: retryDelay(request.attempt),
        maxAttempts,
      });
      if (outcome.status === "accepted") result.accepted += 1;
      else if (outcome.status === "rejected") result.rejected += 1;
      else if (outcome.status === "deferred") result.deferred += 1;
      else if (outcome.status === "dead_letter") result.deadLettered += 1;
      else result.leaseLost += 1;
    } catch {
      const failure = await input.store.fail({
        request,
        errorCode: "credential_rotation_prepare_failed",
        retryDelaySeconds: retryDelay(request.attempt),
        maxAttempts,
      }).catch(() => "lease_lost" as const);
      if (failure === "retry_scheduled") result.failed += 1;
      else if (failure === "dead_letter") result.deadLettered += 1;
      else result.leaseLost += 1;
    }
  }));
  return result;
}
