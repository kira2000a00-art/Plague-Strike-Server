# Idempotent trusted match allocation

`PostgresMatchAllocationStore.createAllocation()` treats `allocationRequestId` as an idempotency key.

After taking the match-scoped transaction lock, the store checks whether that request ID already exists. It returns `created` only when the persisted allocation has the same account, match, server, and process generation, remains in `allocated` status, and has not expired. A reused request ID with different parameters, or an expired/cancelled allocation, returns `allocation_conflict`.

This allows a caller to retry after PostgreSQL committed the allocation but the application lost the COMMIT acknowledgement. The unique primary key on `match_allocations.allocation_request_id` remains the final duplicate-write guard.

The PostgreSQL integration test performs a real allocation commit, simulates loss of the application's acknowledgement after COMMIT, retries the same command, and verifies exactly one row exists. It also verifies that changing the payload while reusing the request ID is rejected.

The test simulates application-level acknowledgement loss after a successful database commit. It does not simulate a raw TCP disconnect or database process failure.

## Idempotent match completion

`PostgresMatchmakingMatchStore.completeAllocation()` also recovers a lost application acknowledgement. If its lease-fenced UPDATE affects no row, it reads the match state and returns success only if the match is already `allocated` to the same server instance. A stale completion for another server remains rejected.

The PostgreSQL integration test simulates acknowledgement loss after the completion UPDATE has committed, verifies that retry returns success for the same server, and verifies that a different server is rejected.

The matchmaking worker retries `completeAllocation()` once when its first acknowledgement is uncertain. Because completion is now idempotent for the same server, a committed completion is counted as allocated rather than incorrectly reported as a lost lease. If the retry also fails, the existing failure/retry path remains in effect.

## Idempotent allocation failure outcomes

A failed allocation attempt is now recorded in `matchmaking_match_allocation_failures`, keyed by `(match_id, lease_token)` in the same transaction that releases the lease and, for terminal failures, expires the ten matched tickets. The durable outcome is either `retry_scheduled` or `failed`.

If the worker loses the COMMIT acknowledgement and retries with the same lease token, the store returns the recorded outcome instead of incorrectly reporting `lease_lost`. Records are retained independently of later leases, so a delayed retry remains identifiable after another worker has claimed the match.

The failure path marks the transaction as potentially open before awaiting BEGIN. If rollback fails, the PostgreSQL client is released with the rollback error so node-postgres destroys it; the original operation error is preserved.

Tests cover lost COMMIT acknowledgement for both retryable and terminal failures, exactly one durable outcome per lease token, uncertain BEGIN, and rollback failure. The acknowledgement-loss tests simulate an application-level lost response after a successful PostgreSQL COMMIT, not a raw TCP disconnect.
