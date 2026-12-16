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
