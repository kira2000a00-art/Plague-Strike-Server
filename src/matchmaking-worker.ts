import { randomUUID } from "node:crypto";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import type { ClaimedMatchmakingMatch } from "./postgres-matchmaking-match-store.js";
import type { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import type { CapacityPlanResult } from "./postgres-capacity-planner.js";

function retryDelay(attempt: number): number {
  return Math.min(60, 5 * (2 ** Math.min(Math.max(attempt - 1, 0), 4)));
}

export async function processMatchmakingBatch(input: {
  store: Pick<PostgresMatchmakingMatchStore,
    "formReadyMatches" | "claimPendingMatches" | "completeAllocation" | "failAllocation">;
  allocator: Pick<PostgresMatchAllocationStore, "allocateMatch">;
  workerId: string;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  capacityPlanner?: { planOne(): Promise<CapacityPlanResult> };
}): Promise<{ formed: number; claimed: number; allocated: number; retryScheduled: number; failed: number; leaseLost: number; capacityPlan?: CapacityPlanResult }> {
  const batchSize = input.batchSize ?? 10;
  const leaseSeconds = input.leaseSeconds ?? 60;
  const maxAttempts = input.maxAttempts ?? 12;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 900 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
    throw new TypeError("Matchmaking worker configuration is outside safe bounds.");
  }

  const formed = await input.store.formReadyMatches(batchSize);
  // One idempotency key per logical batch. Reuse it if the COMMIT
  // acknowledgement is uncertain; never generate a fresh key for that retry.
  const claimRequestId = randomUUID();
  const claimInput = {
    workerId: input.workerId, claimRequestId, limit: batchSize, leaseSeconds,
  };
  let matches: ClaimedMatchmakingMatch[];
  try {
    matches = await input.store.claimPendingMatches(claimInput);
  } catch {
    matches = await input.store.claimPendingMatches(claimInput);
  }
  const result = {
    formed, claimed: matches.length, allocated: 0, retryScheduled: 0, failed: 0, leaseLost: 0,
  };

  await Promise.all(matches.map(async (match: ClaimedMatchmakingMatch) => {
    try {
      const allocationCommand = {
        matchId: match.matchId,
        leaseToken: match.leaseToken,
        region: match.region,
        buildId: match.buildId,
        accountIds: match.players.map(player => player.accountId),
        allocationRequestIds: match.players.map(player => player.allocationRequestId),
        expiresAtSeconds: match.allocationExpiresAtSeconds,
      };
      let allocation: Awaited<ReturnType<typeof input.allocator.allocateMatch>>;
      try {
        allocation = await input.allocator.allocateMatch(allocationCommand);
      } catch {
        // The allocator may have committed all reservations while its COMMIT
        // acknowledgement was lost. Retry the identical lease-bound command
        // before deciding to fail/requeue the match.
        allocation = await input.allocator.allocateMatch(allocationCommand);
      }
      if (allocation.status === "allocated") {
        let completed: boolean;
        try {
          completed = await input.store.completeAllocation(
            match.matchId, match.leaseToken, allocation.serverInstanceId,
          );
        } catch {
          // The UPDATE may have committed even if its acknowledgement was
          // lost. completeAllocation is idempotent for the same server.
          completed = await input.store.completeAllocation(
            match.matchId, match.leaseToken, allocation.serverInstanceId,
          );
        }
        if (completed) result.allocated += 1;
        else result.leaseLost += 1;
        return;
      }
      const retryable = allocation.status === "no_server_capacity";
      const outcome = await input.store.failAllocation({
        matchId: match.matchId,
        leaseToken: match.leaseToken,
        retryable,
        maxAttempts,
        retryDelaySeconds: retryDelay(match.attempt),
        errorCode: retryable ? "no_server_capacity" : "allocation_conflict",
      });
      if (outcome === "retry_scheduled") result.retryScheduled += 1;
      else if (outcome === "failed") result.failed += 1;
      else result.leaseLost += 1;
    } catch {
      const outcome = await input.store.failAllocation({
        matchId: match.matchId,
        leaseToken: match.leaseToken,
        retryable: true,
        maxAttempts,
        retryDelaySeconds: retryDelay(match.attempt),
        errorCode: "allocation_unavailable",
      }).catch(() => "lease_lost" as const);
      if (outcome === "retry_scheduled") result.retryScheduled += 1;
      else if (outcome === "failed") result.failed += 1;
      else result.leaseLost += 1;
    }
  }));
  const capacityPlan = await input.capacityPlanner?.planOne();
  return capacityPlan ? { ...result, capacityPlan } : result;
}
