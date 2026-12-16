# Idempotent matchmaking claim requests

Each logical matchmaking-worker batch receives a UUID claimRequestId. The worker reuses that ID for one retry when the claim transaction's outcome is uncertain.

The matchmaking_match_claim_requests table records the request ID and owning worker in the same transaction that claims one or more matches. Each claimed match stores the request ID alongside its lease. A retry by the same worker returns only leases from that request that are still active; it does not claim new matches or increment attempts. Reusing the request ID from another worker is rejected. A request whose leases have expired or been reclaimed returns an empty result; the caller must use a new request ID for a new logical batch.

Empty polling cycles do not create durable request rows: they claim no leases, change no match state, and consume no attempt budget. A retry of an empty request may therefore observe matches that became available after the first empty result. This is an intentional exception to response-level replay stability because persisting a new UUID for every idle poll would cause unbounded table growth. Durable idempotency records are created only for batches that actually acquire leases.

The PostgreSQL integration test simulates a lost application-level COMMIT acknowledgement after the database commit. It verifies recovery of the same lease token, unchanged attempt count, rejection of cross-worker reuse, and no resurrection after expiry/reclaim. This is not a raw TCP disconnect test or a database crash test.

Claim-request retention is bounded to the two newest accepted non-empty requests per stable worker ID. A new non-empty claim first creates its request record in the same SQL statement/transaction that assigns the new claim ID to matches, then removes request rows older than the two newest for that worker. Keeping the immediately previous request row acts as a bounded tombstone: a delayed retry can be recognized, while its old match references no longer point to active leases. Migration 043 changes the match-to-request foreign key to `ON DELETE SET NULL`, so historical completed matches and older still-pending matches do not keep superseded request rows alive. Older pending matches remain recoverable by `worker_id`; restart recovery re-fences them under the next request ID.

This bounded retention relies on the worker runtime's serialized execution contract: a worker runs one batch at a time, retries an uncertain claim using the same request ID before that batch returns, and cannot start the next logical batch until the previous call has either succeeded or failed. The session advisory lock prevents a second live process with the same worker ID. Because the worker holds one pool connection for the lifetime of that lock, `MATCHMAKING_PG_POOL_MAX` is constrained to at least 2 so the worker retains a connection for transactional work. The immediately previous non-empty request can be safely replayed and returns no claims after reassignment. Direct callers must preserve the serialized sequencing contract; this design does not provide indefinite replay protection for request IDs older than the two-entry retention window.

Migration 042 introduces claim request IDs; migration 043 bounds retained request rows. The matchmaking worker runtime role is granted `DELETE` on the request table solely to remove superseded rows; the runtime-role verifier asserts this privilege. Migration 043 adds a monotonic `request_sequence` identity and a `(worker_id, request_sequence DESC)` index. Retention order is based on this database-assigned insertion sequence, not wall-clock timestamps or UUID ordering. The integration test verifies that a UUID used by an empty poll can later claim newly available work because the empty poll created no durable row.

The worker first locks eligible match rows with `FOR UPDATE SKIP LOCKED`. It inserts a durable claim-request record only when at least one match is selected, then writes the request ID and new lease tokens in the same transaction. Restart recovery follows the same atomic rule: its SQL statement creates the new request row only when recovery candidates exist, before assigning the foreign key. Idle polling therefore performs no permanent idempotency-table writes.

## Worker restart fencing

The runtime requires a stable, unique `MATCHMAKING_WORKER_ID` per worker slot. It acquires a PostgreSQL session advisory lock for that identity before polling; a second live process with the same ID fails closed. On restart, a new claim request first re-fences unfinished matches still assigned to that worker ID, including expired leases, by rotating the lease token and extending the lease without incrementing `attempts`. Old request IDs cannot reclaim leases after they have been attached to the new request. Different worker replicas must use different stable IDs. The advisory-lock session is destroyed if acquisition or release acknowledgement is uncertain; it is never returned to the pool while it may still hold the session lock. The restart-recovery query excludes matches whose allocation window has expired; those matches are handled by the existing expiry transition, which clears the worker lease and expires the associated tickets rather than sending an already-expired match back to the allocator.

Empty claim requests are not persisted. If a retry of an empty poll runs after new matches become available, it may claim them; this is safe because the original empty transaction created no leases or other match-side effects.

`MATCHMAKING_WORKER_ID` is an operational identity, not a secret. The UUID shown in `ops/systemd/matchmaking-worker.env.example` is a placeholder example: deployments must assign a different stable UUID to each concurrently running worker slot and preserve that UUID when restarting or replacing the process in the same slot.


Operational invariant: do not invoke `claimPendingMatches` concurrently for the same worker ID outside the serialized worker runtime. The per-worker transaction advisory lock serializes database mutations, while the runtime's sequential batch loop guarantees that an older request ID is never retried after a newer request has superseded it.


The worker's configured PostgreSQL pool minimum is two connections: one session remains pinned by the worker advisory lock, and at least one additional connection is required for claim and allocation transactions.


The worker claim-request cleanup is performed in the same transaction as the new claim. If loading claimed match rosters or any later statement fails, rollback preserves the prior request row and its match references.


The runtime-role SQL and verifier are changed together so the deployed worker principal has exactly the additional DELETE capability required by compaction; no broader table privileges are added.


CI container note: the PostgreSQL 19 service and backup/restore utility image are pulled from the public Amazon ECR mirror `public.ecr.aws/docker/library/postgres:19` to avoid depending on Docker Hub authentication/rate limits.

The PostgreSQL match-formation integration test that exercises claim-request compaction applies both migrations `042_idempotent_match_claim_requests.sql` and `043_bounded_match_claim_request_retention.sql` to its isolated schema. Applying only migration 042 would leave the original `ON DELETE RESTRICT` foreign key in place and would not represent the current production schema after migration 043.

The retention test verifies that the two newest non-empty request rows remain for that worker. Keeping the immediately previous request ID allows a delayed retry after lease reassignment to be recognized and return no claims; older request IDs beyond this bounded window are not supported for arbitrary delayed external retries. Unfinished matches remain discoverable by `worker_id` for restart recovery.
