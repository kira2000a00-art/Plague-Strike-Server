# 046 — Competitive Containment match formation and allocation baseline

**Status:** transitional Backend foundation. This document describes the existing queue/match/allocation path after replacing the obsolete Mutation Wars playlist identifier. It does not claim that the complete ranked matchmaking specification is implemented.

## Match identity and roster

- The only enabled official competitive playlist is `containment`.
- A formed match requires ten distinct authenticated accounts.
- Tickets must share region, build ID and playlist.
- The current baseline assigns the ten-player roster into two persistent teams of five. The Backend stores the team number as `0` or `1` and a slot from `0` to `4`; the Dedicated Server owns the live Humans/Zombies side assignment and the round-12 side swap.
- The current matcher still uses a cryptographically secure random 5+5 split. This is a temporary formation baseline, **not** the final MMR-balanced Competitive policy.

## Durable formation transaction

Migration 029 remains an immutable historical migration and initially records the prototype playlist identifier. Forward migration 033 updates existing ticket/match rows to `containment` and changes the active match constraint. Do not edit migration 029.

`PostgresMatchmakingMatchStore.formReadyMatches()`:
1. Acquires a PostgreSQL transaction-scoped formation lock.
2. Finds compatible groups of ten unexpired waiting tickets.
3. Locks ten ticket rows with `FOR UPDATE SKIP LOCKED`.
4. Creates a match and ten immutable roster rows.
5. Marks those tickets matched in the same transaction.
6. Rolls back if the full ten-ticket transition does not succeed.

The store uses a stable per-player allocation request ID and the allocator's idempotent retry contract.

## Allocation and lifecycle

The worker claims pending matches using expiring leases and passes the complete roster to the existing trusted atomic Dedicated Server allocator. The allocator selects one ready server with a fresh heartbeat and matching region/build, then allocates all ten players to that server.

The initial allocation window is 15 minutes. Once started, the trusted lifecycle contract renews the ten allocations together using a 120-second rolling lease. The process credential, process generation, server assignment and monotonic per-match lifecycle sequence are checked by the Backend. Completion releases all ten allocations atomically.

The Backend currently stores only a terminal team outcome. It does not yet persist round scores, round-by-round economy summaries or per-player K/D/A/statistics. Those are required by the approved Competitive Containment contract and must be added through a versioned, idempotent Dedicated Server report.

## Not yet implemented

- Party support up to five players; parties must remain indivisible.
- MMR/ranks, calibration runtime and MMR-balanced team formation.
- Low Priority isolated queue.
- Ready check, decline/timeout handling and abandon penalties.
- Redis-backed queue/party/ready-check coordination.
- Round summaries, per-player statistics, match history and competitive profile APIs.
- Global sanctions and the associated audit lifecycle.
- Final production reconnect/rejoin behavior and UE travel integration.

The approved requirements and implementation sequence are in [Competitive Containment — Backend Reset and Implementation Contract](../implementation/002-competitive-containment-backend-reset.md).

## Worker

Build and run:

`npm run build`

`npm run worker:matchmaking`

Required environment:
- `DATABASE_URL`
- `DATABASE_SSL` (`true` or `false`)

Optional worker bounds and tuning remain defined by the existing matchmaking worker configuration.

## Verification boundary

Repository tests use disposable PostgreSQL and fake allocator responses. They do not establish a live 5v5 match, UE 5.8 integration, Linux Dedicated Server runtime, production provider, production deployment or mobile-device compatibility.
