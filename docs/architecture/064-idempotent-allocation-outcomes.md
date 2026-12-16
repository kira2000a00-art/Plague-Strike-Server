# Idempotent allocation operations and durable failure outcomes

## Allocation request idempotency

Each individual allocation is keyed by allocationRequestId. A retry returns success only when the existing row matches the same account, match, server instance, process generation, and expiry; the current server row still reports that same process generation; the heartbeat is fresh; and the server remains in an allocated, in_match, or draining state. Reusing the key with any changed payload is a conflict. The transaction locks the existing allocation and server rows before deciding. It rolls back/destroys an uncertain PostgreSQL client when transaction state cannot be safely recovered.

The match-level allocateMatch operation also recognizes an exact replay of the complete roster and allocation expiry. It returns the same server assignment only while all existing allocations remain active, the server process generation still matches, and the server heartbeat remains fresh.

## Match completion

A completion is accepted only when the match lease is still valid, the server heartbeat is fresh, the server is in an allocation-capable active state, and all ten player allocations are active on the requested server and match the server's current process generation. A retry after a lost COMMIT acknowledgement succeeds only if the match is already allocated to that same server and the same process generation still owns all ten active allocations. A stale completion for a different server or an old process generation remains rejected. The worker retries one time after an uncertain completion acknowledgement, using the same match, lease token, and server identity.

## Durable failure outcomes

Each failed lease attempt writes one row to matchmaking_match_allocation_failures keyed by (match_id, lease_token), in the same transaction as the lease transition and any terminal ticket expiration. If COMMIT succeeds but its acknowledgement is lost, a retry reads and returns the original outcome instead of reporting lease_lost or writing a second outcome. The original error_code remains persisted in the outcome row for audit and is not overwritten by the retry. The matchmaking runtime role receives only SELECT and INSERT on this table; the runtime-role verifier checks those exact grants.

The table intentionally keeps one record per failed lease attempt for the lifetime of the corresponding match record. Its primary key bounds duplicates per lease token, while the match retry limit bounds the number of outcomes per match. Any future archival/deletion policy must preserve the documented replay window before deleting these records.

## Validation boundary

CI uses disposable PostgreSQL 19 and integration tests that simulate application-level loss of a COMMIT acknowledgement after PostgreSQL has committed. This is not a raw TCP disconnect, database crash, real provider integration, production deployment, or load test.
