import assert from "node:assert/strict";
import test from "node:test";
import { processMatchmakingBatch } from "./matchmaking-worker.js";

const match = {
  matchId: "11111111-1111-4111-8111-111111111111",
  region: "europe" as const,
  buildId: "psz-0.1.0",
  allocationExpiresAtSeconds: 1_900_000_000,
  attempt: 1,
  leaseToken: "22222222-2222-4222-8222-222222222222",
  players: Array.from({ length: 10 }, (_, index) => ({
    accountId: "account-" + index,
    allocationRequestId: "request-" + index,
    team: (index < 5 ? 0 : 1) as 0 | 1,
    teamSlot: index < 5 ? index : index - 5,
  })),
};

function harness(allocation: { status: "allocated"; serverInstanceId: string } |
  { status: "no_server_capacity" } | { status: "allocation_conflict" } =
  { status: "allocated", serverInstanceId: "33333333-3333-4333-8333-333333333333" }) {
  const calls: string[] = [];
  const store = {
    formReadyMatches: async () => { calls.push("form"); return 1; },
    claimPendingMatches: async (input: { claimRequestId: string }) => {
      calls.push("claim");
      assert.match(input.claimRequestId, /^[0-9a-f-]{36}$/i);
      return [match];
    },
    completeAllocation: async () => { calls.push("complete"); return true; },
    failAllocation: async (input: { retryable: boolean; errorCode: string }) => {
      calls.push("fail:" + input.retryable + ":" + input.errorCode);
      return input.retryable ? "retry_scheduled" as const : "failed" as const;
    },
  };
  const allocator = {
    allocateMatch: async (command: {
      matchId: string; leaseToken: string; accountIds: string[]; allocationRequestIds: string[]; expiresAtSeconds: number;
    }) => {
      calls.push("allocate");
      assert.equal(command.matchId, match.matchId);
      assert.equal(command.leaseToken, match.leaseToken);
      assert.equal(command.accountIds.length, 10);
      assert.equal(command.allocationRequestIds.length, 10);
      assert.equal(command.expiresAtSeconds, match.allocationExpiresAtSeconds);
      return allocation.status === "allocated"
        ? { ...allocation, allocations: command.accountIds.map((accountId, index) => ({ accountId, allocationRequestId: command.allocationRequestIds[index]! })) }
        : allocation;
    },
  };
  return { store, allocator, calls };
}

test("forms and allocates a full match through the existing atomic allocator", async () => {
  const h = harness();
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.deepEqual(result, { formed: 1, claimed: 1, allocated: 1, retryScheduled: 0, failed: 0, leaseLost: 0 });
  assert.deepEqual(h.calls, ["form", "claim", "allocate", "complete"]);
});

test("retries an uncertain claim with the exact same request ID", async () => {
  const h = harness();
  const requestIds: string[] = [];
  let first = true;
  h.store.claimPendingMatches = async (input: { claimRequestId: string }) => {
    requestIds.push(input.claimRequestId);
    if (first) {
      first = false;
      throw new Error("simulated lost claim COMMIT acknowledgement");
    }
    return [match];
  };
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.claimed, 1);
  assert.equal(requestIds.length, 2);
  assert.equal(requestIds[0], requestIds[1]);
});

test("recovers a committed allocation when its first COMMIT acknowledgement is lost", async () => {
  const h = harness();
  const original = h.allocator.allocateMatch;
  let first = true;
  h.allocator.allocateMatch = async command => {
    if (first) {
      first = false;
      h.calls.push("allocate-ack-lost");
      throw new Error("simulated lost allocation COMMIT acknowledgement");
    }
    return original(command);
  };
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.allocated, 1);
  assert.equal(result.leaseLost, 0);
  assert.deepEqual(h.calls, ["form", "claim", "allocate-ack-lost", "allocate", "complete"]);
});

test("recovers committed match completion when the first acknowledgement is lost", async () => {
  const h = harness();
  let firstCompletion = true;
  h.store.completeAllocation = async () => {
    h.calls.push("complete-attempt");
    if (firstCompletion) {
      firstCompletion = false;
      throw new Error("simulated lost completion acknowledgement");
    }
    return true;
  };
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.allocated, 1);
  assert.equal(result.leaseLost, 0);
  assert.deepEqual(h.calls, ["form", "claim", "allocate", "complete-attempt", "complete-attempt"]);
});

test("no ready server capacity is retried instead of discarding a formed match", async () => {
  const h = harness({ status: "no_server_capacity" });
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.retryScheduled, 1);
  assert.ok(h.calls.includes("fail:true:no_server_capacity"));
});

test("a permanent allocation conflict fails the match and releases its tickets", async () => {
  const h = harness({ status: "allocation_conflict" });
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.failed, 1);
  assert.ok(h.calls.includes("fail:false:allocation_conflict"));
});

test("unexpected allocator errors are retried with the same durable match identity", async () => {
  const h = harness();
  h.allocator.allocateMatch = async () => { throw new Error("database unavailable"); };
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.retryScheduled, 1);
  assert.ok(h.calls.includes("fail:true:allocation_unavailable"));
});

test("lost lease after successful allocation is reported without changing the match", async () => {
  const h = harness();
  h.store.completeAllocation = async () => false;
  const result = await processMatchmakingBatch({ ...h, workerId: "worker-1" });
  assert.equal(result.leaseLost, 1);
  assert.equal(result.allocated, 0);
});
