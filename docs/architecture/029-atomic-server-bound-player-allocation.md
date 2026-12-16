# 029 — Atomic server-bound player allocation

## Implemented store behavior

`PostgresMatchAllocationStore.allocateMatch` now accepts an already-formed match roster and atomically selects one ready server by region/build, then inserts every player's allocation in one PostgreSQL transaction. It locks the match ID, player accounts in stable order, and selected server row. Concurrent match allocations cannot claim the same final ready server or split one match across servers. Draining servers are excluded from new match selection, while existing allocations remain discoverable for reservation issuance and match completion. An exact retry of the same match ID, roster, allocation request IDs and expiry returns the original server assignment; changed payloads or an expired/stale assignment fail closed.

`PostgresMatchAllocationStore.createAllocation` remains available for trusted single-player allocation into an already-selected server. It uses the same match/account/server lock ordering and enforces the same health, match-binding, and capacity rules.

1. Serializes requests for the match ID and rejects a match ID already allocated.
2. Locks all player account IDs in stable sorted order and expires each account's stale allocation.
3. Selects one `ready` server matching the requested region/build, with a fresh heartbeat, zero connected players, and enough capacity for the complete roster; selection uses `FOR UPDATE SKIP LOCKED`.
4. Transitions that server to `allocated` and inserts all player allocation rows in the same transaction.
5. Rejects duplicate account/request IDs and any unique conflict; transaction rollback leaves the server unallocated.
6. Supports exact idempotent retries by returning the existing assignment only when the complete roster, request IDs, expiry and live server heartbeat all match.
6. Rejects expired requests using the database clock.

For single-player allocation, the store locks the match ID, account, and target server; it requires a fresh heartbeat, permits only `ready` or same-match `allocated` state, and uses the same capacity check. A server with an active allocation cannot be assigned to a different match. It returns to `ready` only after prior reservations expire and the heartbeat reports zero connected players.

The server-row lock serializes concurrent requests targeting the same server. Match and account advisory locks prevent one match from being split across servers and one account from receiving concurrent active allocations.

## Why capacity is conservative

An allocation row remains active for its configured expiry even after the admission reservation is consumed. Until the Dedicated Server lifecycle reports authoritative player-count changes and the backend models the reservation-to-connected transition, the same seat may be counted both as a connected player and as a still-live allocation. This can temporarily underutilize a server, but it avoids overbooking. Do not reduce this safety margin without adding an atomic reservation/connection lifecycle.

## What this does not implement

- It selects by region and build only. It does not measure latency or apply playlist, party policy, skill, anti-cheat, or cross-region fallback rules.
- It does not provision a cloud/Agones/Edgegap server or confirm that the provider instance is ready.
- It does not create matchmaking tickets, group parties, or form matches.
- It does not persist a separate match-level allocation object; the roster is represented by per-player rows committed atomically.
- It does not release a server when a match ends or reconcile crashes beyond the existing expiry/heartbeat checks.
- The private HMAC-authenticated endpoint is documented in docs/architecture/030-internal-match-allocation-endpoint.md; it accepts only an already-formed roster.
- It does not run inside an Unreal Dedicated Server.

The method is a persistence primitive for a trusted allocator. No production allocator service is selected or deployed.

## Tests

The PostgreSQL integration test covers:
- atomic selection by region/build and transition from ready to allocated;
- full roster allocation in one transaction;
- concurrent match requests competing for the final ready server;
- exact idempotent retry and changed-roster rejection;
- prevention of match splitting across multiple servers;
- multiple player allocations for the same match;
- rejection of a different match on the same allocated server;
- rejection beyond max_players;
- concurrent allocation attempts for one account;
- offline and stale-heartbeat server rejection;
- occupied server rejection when no live match allocation remains;
- expired allocation rejection;
- reuse only after prior reservations expire and heartbeat reports zero connected players.

The full CI PostgreSQL 19 integration suite must pass before treating this change as verified.
