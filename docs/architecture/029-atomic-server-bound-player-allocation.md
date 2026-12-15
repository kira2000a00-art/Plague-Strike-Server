# 029 — Atomic server-bound player allocation

## Implemented store behavior

`PostgresMatchAllocationStore.createAllocation` now performs a single PostgreSQL transaction for each player-to-match/server allocation:

1. Acquires a transaction-scoped advisory lock for the player account.
2. Locks the selected `server_instances` row with `FOR UPDATE`.
3. Requires a fresh heartbeat within the configured `SERVER_HEARTBEAT_MAX_AGE_SECONDS`.
4. Expires the player's previous allocation if its expiry has passed.
5. Returns an allocated server to `ready` only when it has zero connected players and no unexpired player allocations.
6. Accepts only `ready` or `allocated` server states. A `ready` server transitions to `allocated` in the same transaction as the first player allocation.
7. Allows additional players only for the same match already bound to that server.
8. Enforces the conservative capacity rule: connected player count plus unexpired player allocations must remain below `max_players`.
9. Rejects allocations that are already expired according to the database clock.
10. Commits the player allocation; any unique conflict or failed precondition is fail-closed.

The server-row lock serializes concurrent requests targeting the same server. The account advisory lock and partial unique index prevent one account from receiving concurrent active allocations.

## Why capacity is conservative

An allocation row remains active for its configured expiry even after the admission reservation is consumed. Until the Dedicated Server lifecycle reports authoritative player-count changes and the backend models the reservation-to-connected transition, the same seat may be counted both as a connected player and as a still-live allocation. This can temporarily underutilize a server, but it avoids overbooking. Do not reduce this safety margin without adding an atomic reservation/connection lifecycle.

## What this does not implement

- It does not select a server by region, build, latency, playlist, party size, or skill.
- It does not provision a cloud/Agones/Edgegap server or confirm that the provider instance is ready.
- It does not create matchmaking tickets, group parties, or form matches.
- It does not reserve an entire match's capacity as one atomic match-level allocation object.
- It does not release a server when a match ends or reconcile crashes beyond the existing expiry/heartbeat checks.
- It does not expose a public or service-authenticated allocation endpoint.
- It does not run inside an Unreal Dedicated Server.

The method is a persistence primitive for a trusted allocator. No production allocator service is selected or deployed.

## Tests

The PostgreSQL integration test covers:
- transition from ready to allocated;
- multiple player allocations for the same match;
- rejection of a different match on the same allocated server;
- rejection beyond max_players;
- concurrent allocation attempts for one account;
- offline and stale-heartbeat server rejection;
- occupied server rejection when no live match allocation remains;
- expired allocation rejection;
- reuse only after prior reservations expire and heartbeat reports zero connected players.

The full CI PostgreSQL 16 integration suite must pass before treating this change as verified.
