# Idempotent matchmaking claim requests

Each logical matchmaking-worker batch receives a UUID claimRequestId. The worker reuses that ID for one retry when the claim transaction's outcome is uncertain.

The matchmaking_match_claim_requests table records the request ID and owning worker in the same transaction that claims one or more matches. Each claimed match stores the request ID alongside its lease. A retry by the same worker returns only leases from that request that are still active; it does not claim new matches or increment attempts. Reusing the request ID from another worker is rejected. A request whose leases have expired or been reclaimed returns an empty result; the caller must use a new request ID for a new logical batch.

Empty polling cycles do not create durable request rows: they claim no leases, change no match state, and consume no attempt budget. A retry of an empty request may therefore observe matches that became available after the first empty result. This is an intentional exception to response-level replay stability because persisting a new UUID for every idle poll would cause unbounded table growth. Durable idempotency records are created only for batches that actually acquire leases.

The PostgreSQL integration test simulates a lost application-level COMMIT acknowledgement after the database commit. It verifies recovery of the same lease token, unchanged attempt count, rejection of cross-worker reuse, and no resurrection after expiry/reclaim. This is not a raw TCP disconnect test or a database crash test.

Non-empty request rows are retained as durable idempotency records. A bounded retention/cleanup policy is intentionally not introduced here because deleting a request record would permit a delayed retry to be interpreted as a new claim.

Migration 042 follows the existing migration sequence on the stacked PR #59 base.

The worker first locks eligible match rows with `FOR UPDATE SKIP LOCKED`. It inserts a durable claim-request record only when at least one match is selected, then writes the request ID and new lease tokens in the same transaction. Idle polling therefore performs no permanent idempotency-table writes. Durable records are still retained for non-empty batches until a separately designed bounded retry horizon can make cleanup safe.

## Worker restart fencing

The runtime requires a stable, unique `MATCHMAKING_WORKER_ID` per worker slot. It acquires a PostgreSQL session advisory lock for that identity before polling; a second live process with the same ID fails closed. On restart, a new claim request first re-fences unfinished matches still assigned to that worker ID, including expired leases, by rotating the lease token and extending the lease without incrementing `attempts`. Old request IDs cannot reclaim leases after they have been attached to the new request. Different worker replicas must use different stable IDs. The advisory-lock session is destroyed if acquisition or release acknowledgement is uncertain; it is never returned to the pool while it may still hold the session lock. The restart-recovery query excludes matches whose allocation window has expired; those matches are handled by the existing expiry transition, which clears the worker lease and expires the associated tickets rather than sending an already-expired match back to the allocator.

Empty claim requests are not persisted. If a retry of an empty poll runs after new matches become available, it may claim them; this is safe because the original empty transaction created no leases or other match-side effects.

`MATCHMAKING_WORKER_ID` is an operational identity, not a secret. The UUID shown in `ops/systemd/matchmaking-worker.env.example` is a placeholder example: deployments must assign a different stable UUID to each concurrently running worker slot and preserve that UUID when restarting or replacing the process in the same slot.
