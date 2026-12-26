# 051 — Expired Dedicated Server allocation and match-lease recovery

## Purpose

A match that never starts before its allocation window expires, or whose 120-second rolling lease expires after start, cannot be completed by a late server report. The backend must release the affected players safely without inventing a win, draw or no-contest result. This is separate from the live match completion endpoint.

## Recovery transaction

`PostgresExpiredMatchLeaseRecoveryStore` scans a bounded set of `allocated` matches whose `allocation_expires_at` has passed and `in_progress` matches whose `lease_expires_at` has passed. For each candidate it uses the same per-match advisory lock and lock order as trusted lifecycle writes: match advisory lock, assigned server row, then match row. It rechecks state and expiry after acquiring locks.

The transaction requires the immutable ten-player roster and exactly ten expired allocations bound to the same assigned server and the server's current process generation. It also refuses to take the server offline if another allocated or in-progress match references that server. Missing server identity, generation mismatch, unexpired/partial/duplicate allocations, or an overlapping active match is classified as inconsistent and left unchanged for operator review.

For a consistent expired match, one transaction:

1. Changes all ten allocations from `allocated` to `expired`.
2. Expires already-expired reservations and cancels any anomalous still-live reservations, clearing every protected grant token.
3. Marks the ten matched queue tickets `expired` and clears their `match_id`, allowing players to enqueue again.
4. Marks the assigned server `offline` unless it is already terminated. It deliberately preserves the last reported `current_players` value; lease expiry is not proof that the process stopped or that players disconnected.
5. Changes the match to `failed`, clears its active server/lease fields and records `allocation_window_expired` for a match that never started or `match_lease_expired` for a started match. It does not create a row in `matchmaking_match_results` and does not manufacture an outcome.

The transaction is idempotent under retries and concurrent maintenance invocations. A candidate completed by the server before recovery obtains the advisory lock is skipped after the state recheck.

The matchmaking worker also performs bounded inline cleanup for expired `allocation_pending` matches while claiming work. That path uses the same match-advisory-lock then server-row lock order, expires allocations and matched tickets, cancels every still-reserved admission grant and clears its protected token before considering the server reusable. Terminal allocation failure performs the same reservation invalidation. Independently, admission-grant consumption checks the exact account/match/server/process-generation allocation under the server-row lock and refuses redemption unless that allocation is still `allocated` and unexpired. This prevents a previously issued but not-yet-expired token from being redeemed after its match allocation has expired or been released.

## Bounded candidate scanning

Migration 032 adds a monotonic identity-backed `recovery_scan_id` to each match and a singleton persistent cursor. A short claim transaction takes a dedicated global advisory lock, reads and advances the cursor within a fixed `scan_ceiling_id` high-water mark, and commits a bounded keyset page before the per-match recovery transactions begin. This serializes page claims across API/maintenance processes without holding a global lock while individual matches are reconciled.

The scan orders by the immutable increasing identity, not by mutable expiry timestamps. An inconsistent row is counted and left unchanged, but it no longer pins every later invocation to the same first page. The ceiling is captured at the start of each sweep. Rows inserted later are excluded from that sweep, so a continuous stream of new expired rows cannot prevent it from reaching its end. When no candidates remain below the ceiling, the cursor wraps to the beginning and captures a fresh ceiling, so matches that became expired behind the cursor and rows inserted during the prior sweep are eventually reconsidered. If a process crashes after claiming a page, those candidates are revisited on a later wrap; the cursor is a progress hint, not a destructive claim or a state transition. Per-match advisory locks and state/expiry rechecks remain the authority for recovery.

This bounds each invocation's candidate work and guarantees sweep progress against a finite high-water mark, preventing persistent early inconsistent rows or continuous new arrivals from pinning the scan. It does not guarantee immediate recovery of a row inserted/expired behind the current cursor; it is revisited in a subsequent sweep.

## Operations

The existing maintenance command now includes expired match allocations and leases in both modes:

- `npm run maintenance -- --dry-run` reports the bounded number of expired pre-start allocations and in-progress leases without changing rows.
- `npm run maintenance -- --apply` runs the existing cleanup, marks stale servers offline, then recovers up to 100 expired matches (pre-start allocations or in-progress leases) in one invocation.

The maintenance command is not a scheduler. Production must explicitly configure and monitor an external scheduler after deployment. The store supports a maximum batch of 1,000 candidates; the command intentionally applies a smaller batch of 100.

## Safety boundary and remaining work

- A server is marked offline to block new admission and allocation. The recovery transaction does not set `current_players` to zero.
- Process restart and credential rotation must wait until a trusted provider adapter confirms the old process is stopped and the server is safe to reuse. A missing heartbeat alone is not proof of process termination.
- The server registry refuses process-credential rotation and provider termination while any `allocated` or `in_progress` match still references that server, even if allocation timestamps have expired. A late `ready` heartbeat also cannot make the server allocatable while an in-progress match remains unresolved. Recovery must first atomically fail an expired allocated or in-progress match; only then can the orchestrator complete its independent provider-stop checks, reconcile the player count to zero and rotate the process credential or terminate the server.
- This does not implement disconnect/reconnect, player migration, match resume, UE travel, provider process termination, or automatic server restart.
- It is backend code tested against disposable PostgreSQL 19 only. No UE 5.8 Linux process, real provider, production database or live outage has been tested.

## Concurrency regression coverage

The PostgreSQL integration suite first acquires the target match's transaction advisory lock from a dedicated connection. It then starts two bounded recovery invocations and a late authenticated `completed` event, and polls `pg_locks` until all three transactions are confirmed waiting on that exact advisory lock. Only then does it release the barrier. This establishes actual lock contention rather than relying on asynchronous scheduling. The expected invariant is one recovery transition, no partial allocation/ticket release, no persisted result for the expired match, and preservation of the last reported player count. The late completion may be rejected as `match_conflict` or `server_not_ready`, depending on which transaction acquires the lock first after the barrier is released.

This is a backend database regression test, not evidence of live process termination or UE Dedicated Server behavior.
