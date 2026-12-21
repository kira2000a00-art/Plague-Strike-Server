# 046 — Containment 5v5 match formation and allocation worker

## Scope

This stage adds the first trusted match-formation policy to the durable queue:
- Only the exact playlist ID `containment` is eligible.
- A match requires exactly ten distinct accounts.
- Tickets must have the same region, build ID and playlist.
- Team assignment is randomized with a cryptographically secure shuffle, then split into two teams of five with slots 0–4.
- No skill/MMR, latency scoring, party grouping, region fallback, queue priority or other playlist is inferred or implemented.

This is the backend representation of the currently selected Containment 5v5 queue rule. It is not a claim that UE gameplay or team semantics have been implemented.

## Durable formation transaction

Migration 029 introduced the original match schema. Migration 061 renames the former playlist ID to `containment` in existing ticket and match rows, then constrains newly persisted match rows to that ID. The historical migration is left unchanged so already-applied migration history remains immutable. The current matcher and public HTTP intake accept only `containment`.

The match schema provides:
- `matchmaking_matches`: match state, immutable queue identity, allocation expiry, retry/lease fields and final server assignment.
- `matchmaking_match_players`: immutable ten-player roster, stable per-player allocation request IDs and team/slot assignment.

`PostgresMatchmakingMatchStore.formReadyMatches()`:
1. Takes a PostgreSQL transaction-scoped advisory lock so only one formation transaction runs at a time across worker instances.
2. Finds eligible queue groups with at least ten unexpired waiting tickets and snapshots the oldest ten candidate accounts.
3. Acquires those accounts' advisory locks in sorted account-ID order, using the same lock namespace as enqueue/cancel.
4. Locks the selected candidate tickets using `FOR UPDATE SKIP LOCKED`, rechecking that they remain waiting and unexpired.
4. Creates the match and ten roster rows.
5. Marks exactly those ten tickets `matched` and binds their match ID in the same transaction.
6. Rolls back the entire formation if any of the ten ticket state changes unexpectedly.

The global formation lock prevents concurrent matcher workers from forming duplicate matches from the same queue. Per-account advisory locks serialize formation with enqueue and cancellation. The shared lock order is account advisory lock first, ticket row lock second; this prevents a new waiting ticket from being inserted after an account's existing ticket is matched, and avoids a row-lock/advisory-lock inversion.

## Allocation handoff and recovery

The worker claims `allocation_pending` matches with a lease and stable roster request IDs, then calls the `PostgresMatchAllocationStore.allocateMatch()` trusted backend method. Before selecting a server, the allocator locks and validates the canonical `matchmaking_matches` row: the match must exist, use `containment`, match the command's region/build, remain inside its fixed allocation window, match the command's whole-second expiry, derived by flooring the canonical database deadline (so reservations never extend the deadline through rounding), and be either `allocation_pending` or an eligible completed-allocation retry. It then locks the canonical `matchmaking_match_players` rows and requires exactly ten distinct accounts and request IDs, five players per team, slots 0–4 in each team, and an exact account-to-request-ID mapping to the command. Match IDs must be UUIDs. Missing matches, failed/expired matches, mismatched metadata or rosters return `allocation_conflict` before server state is changed.

The allocator atomically selects one ready, fresh-heartbeat Dedicated Server in the exact region/build and allocates all ten canonical players to that one server, requiring capacity for ten. It rechecks the command expiry immediately before commit and rolls back the entire batch if the deadline elapsed while waiting for account or server locks. Exact retries are accepted only when the persisted allocations match the canonical roster and, after the match row is marked `allocated`, its server ID matches the persisted allocation server.

The match stores a fixed 15-minute allocation/admission deadline. This is not the gameplay match duration. Retries reuse the same match ID, player roster, allocation request IDs and expiry timestamp. The allocator's exact-retry behavior therefore recovers a successful database allocation if the worker loses its acknowledgement before marking the match allocated. A successor worker can reclaim the expired worker lease and call the allocator again; when all ten persisted reservations still match the canonical roster, server process generation and floored deadline, the allocator returns the same server and allocation set without inserting duplicates. The integration test simulates the original lease expiring after the allocation transaction commits, then verifies the successor completes the same match. Before the match store marks a lease complete, it takes the per-match advisory lock, locks the target server row, and verifies the server's current process generation and fresh-heartbeat window. This follows the same advisory-lock → server-row → match-row order as the Dedicated Server lifecycle store, so heartbeat, stale-server sweep, credential rotation and match lifecycle cannot change the server row during the completion decision. The stale-server sweep uses `FOR UPDATE SKIP LOCKED`: if a heartbeat already owns the server row, the sweep skips it and lets the heartbeat refresh the lease; if the sweep wins first, the heartbeat observes the committed offline state. The PostgreSQL registry integration test holds the server row, waits until a heartbeat is blocked on it, runs the stale sweep and verifies that the sweep changes no row before releasing the heartbeat. Its conditional UPDATE independently verifies the persisted handoff: exactly ten canonical player rows and exactly ten active allocation rows; every player must map to the matching account and stable request ID; all reservations must target the supplied server, carry that server's current process generation, and expire at the match's exact allocation deadline. The server must match the match region/build, support at least ten players, and be in an allocation-compatible state. A stale lease, missing/extra reservation, mixed server, wrong generation, mismatched expiry or incomplete roster leaves the match pending for the current lease owner or its successor; it cannot be marked allocated.

Expired match recovery is a bounded cursor-driven scan. Each candidate is reconciled in its own transaction under a per-match advisory lock, then the assigned server row is locked before the match row. A PostgreSQL 19 integration test exercises one batch containing two simultaneously expired, internally consistent matches on different servers alongside more than 100 inconsistent candidates; both valid matches must fail atomically, with all ten allocations and ten tickets expired for each. The same test suite verifies that a second unresolved match on the same server blocks recovery rather than allowing one transaction to release a server still referenced by another match. Concurrent recovery invocations for the same match are serialized, so only one performs the transition.

There is not yet a trusted match-start/match-end signal, active-allocation renewal, result persistence or reconnect lifecycle. Consequently, this 15-minute allocation expiry is only a bootstrap/admission window; it must not be treated as a complete live-match lifecycle. The account requeue guard currently blocks while the match is pending allocation or while its allocation window is unexpired. Before enabling this worker for live production matches, a follow-up stage must implement server-authenticated match start/end, allocation renewal or explicit release, and disconnect/reconnect policy.

- The matchmaking worker may invoke the optional `PostgresCapacityPlanner` after allocation attempts. It is disabled unless `CAPACITY_PLANNER_ENABLED=true` and trusted operator configuration is supplied. It counts waiting groups of ten and pending allocations, compares them with fresh ready servers, warming servers and outstanding provisioning intents, then creates at most one durable intent per pass under a global PostgreSQL advisory lock. Global and per-region fleet caps prevent concurrent workers from exceeding configured resource-count ceilings. Machine type and image ID come only from worker configuration, never from player tickets. See architecture 035 for settings and limitations.
- The planner enforces resource-count caps, not a currency budget; real spend limits require a selected provider and authoritative pricing/usage integration.
- No ready server capacity is retryable with bounded backoff.
- Unexpected allocator/storage failures are retried with the same stable match identity.
- A permanent allocation conflict or exhausted retry/deadline window marks the match failed and expires its matched tickets so those accounts can queue again.
- Lease tokens fence stale workers. A worker whose lease expired cannot finalize or fail a match after another worker has claimed it. Allocation completion also requires the fixed admission deadline to remain open; a still-active worker lease cannot extend that deadline.
- An abandoned allocation-pending match whose lease expires beyond its allocation deadline is failed and its tickets are expired during a later claim cycle.

Exact allocation retries remain valid while the assigned server is draining, because draining prevents new assignments but must not invalidate a previously committed match reservation. This does not permit new allocations on a draining server.

## Worker

Start after compiling:

`npm run build`
`npm run worker:matchmaking`

Required environment:
- `DATABASE_URL`
- `DATABASE_SSL` (`true` or `false`)

Optional:
- `DATABASE_SSL_CA` (only with `DATABASE_SSL=true`)
- `MATCHMAKING_PG_POOL_MAX` (default 5, range 1–30)
- `MATCHMAKING_HEARTBEAT_MAX_AGE_SECONDS` (default 30, range 5–3600)
- `MATCHMAKING_POLL_INTERVAL_MS` (default 1000, range 250–60000)
- `MATCHMAKING_BATCH_SIZE` (default 10, range 1–100)
- `MATCHMAKING_LEASE_SECONDS` (default 60, range 10–900)
- `MATCHMAKING_MAX_ATTEMPTS` (default 12, range 1–100)

The worker requires a PostgreSQL role with only the required access to queue, match, roster, server registry and allocation tables. It does not need provider credentials, provider adapter code, production signing keys or cloud account access. Database role provisioning/grants are deployment work and are not created by this migration.

## Not included

- Other playlists, parties, MMR/skill, ping measurement or region fallback.
- Match completion, result persistence, reconnect/rejoin, team switching or player disconnect lifecycle.
- A public match/server address response or UE client travel.
- A concrete provider, cloud resources, production secrets, deployment, paid resources or billing.
- UE 5.8 client / Linux Dedicated Server runtime tests. These require the user's development PC and a real built server binary.

CI tests use disposable PostgreSQL and fake allocator responses. The allocator integration suite applies the real matchmaking migrations and verifies canonical match/roster validation, absent and failed matches, region/build/roster mismatches, the 5+5 slot layout, completed-allocation exact retries, server-ID fencing, transaction rollback and capacity contention. Other tests verify transactional formation, queue eligibility and concurrent claim fencing. They do not establish a live online match.
