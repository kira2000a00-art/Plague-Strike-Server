# Parallel matchmaking formation

## Concurrency model

Match formation does not require a global advisory lock. Each worker first discovers region/build groups with at least ten waiting Mutation Wars tickets, then selects up to ten ticket rows using FOR UPDATE SKIP LOCKED. Concurrent workers may observe the same group, but their row locks partition the available ticket rows: they either form separate disjoint matches or one worker sees fewer than ten unlocked tickets and skips the group. Ticket status transitions and match/player inserts remain in one PostgreSQL transaction.

The account-level unique waiting-ticket index prevents the same account from entering two waiting batches. The match formation transaction still verifies ten distinct accounts and requires exactly ten successful waiting-to-matched transitions before commit.

## Indexing

Migration 045 adds a partial covering index for the fixed Mutation Wars formation path, keyed by region/build and queue order, with expires_at included for the expiry predicate. The existing queue index remains useful for selecting the oldest rows within one region/build group.

## Validation boundary

The PostgreSQL integration test holds the first worker's selected ten ticket rows open while a second worker forms another match. Both transactions must succeed with disjoint ticket sets. This verifies concurrency correctness for this two-worker interleaving; it is not a throughput benchmark or evidence of 100k concurrent-user capacity.

## Remaining serialization boundary

The optional capacity planner is intentionally unchanged. When enabled, the matchmaking worker currently invokes planOne() once per batch, and the planner takes a global advisory transaction lock to enforce fleet-wide provisioning caps across regions. That lock is a separate, deliberate quota invariant and must not be removed without an atomic global quota-reservation design. CAPACITY_PLANNER_ENABLED defaults to false. Before enabling it at scale, move planning to a separately throttled worker or add a measured scheduling interval.
