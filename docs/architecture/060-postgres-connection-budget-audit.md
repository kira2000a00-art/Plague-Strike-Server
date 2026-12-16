# PostgreSQL connection-budget audit (2026-12-16)

## Scope and status

This is a source-code configuration audit of the current PR #59 head. It is not a production database measurement. No production database, PgBouncer deployment, or representative load test is available.

## Verified implementation

- The API creates one `pg.Pool` in `src/server.ts`. Its `max` comes from `PG_POOL_MAX`, default 10, bounded from 1 to 100 by `src/server-config.ts`.
- The matchmaking worker creates its own pool in `src/matchmaking-worker-main.ts`. `MATCHMAKING_PG_POOL_MAX` defaults to 5 and is bounded from 2 to 30 because one connection is pinned for the lifetime of the worker's session advisory lock; at least one additional connection is required for database work.
- Provider operation, provider provisioning, server registration, and process bootstrap workers each construct their own pools in their respective `*-main.ts` entry points. Their pool maxima are independently configured, default to 5, and are bounded from 1 to 30.
- These pools configure a 5-second connection timeout and 30-second idle timeout. The API and several worker entry points also configure TLS explicitly from environment configuration.
- Each process closes its pool during its normal shutdown path.

## Finding: no deployment-wide connection budget

The code limits each individual pool, but does not calculate or enforce a deployment-wide PostgreSQL connection ceiling across API replicas and worker replicas.

The effective upper bound is therefore a deployment calculation, not a single application setting:

`total client connections <= API replicas × API pool max + sum(worker replicas × each worker pool max) + migration/maintenance/monitoring connections`

The repository does not currently supply a validated production replica-count and pool-budget configuration. Consequently, the individual pool limits must not be interpreted as a safe aggregate database connection limit.

## Finding: query and lock execution ceilings are not centrally configured

The inspected pool constructors set connection and idle timeouts, but do not set a common policy for PostgreSQL `statement_timeout`, `lock_timeout`, or `idle_in_transaction_session_timeout`.

This is not by itself proof of a production defect: appropriate values depend on transaction semantics and deployment topology. However, without an explicit policy, a blocked query or lock wait can occupy a pool client longer than intended. Applying a blanket timeout without reviewing each transaction could also break valid lifecycle and provisioning operations.

## Transaction review observations

- Match lifecycle writes and expired-lease recovery both use a per-match advisory transaction lock before locking the server row and then the match row.
- The recovery path revalidates lease expiry and allocation consistency inside the transaction before changing allocations, reservations, tickets, server state, and match state.
- Matchmaking ticket enqueue and cancellation use a per-account advisory transaction lock.
- The capacity planner uses a global advisory transaction lock to serialize fleet-cap decisions. This preserves its quota invariant but is a deliberate concurrency bottleneck that must be measured rather than removed casually.
- These observations are code review findings, not a proof of race-freedom under arbitrary load.

## Transaction rollback failure handling follow-up

A source audit found three transaction-owning stores that swallowed rollback errors and then called `client.release()` without an error:
- `src/postgres-match-lifecycle-store.ts`
- `src/postgres-matchmaking-ticket-store.ts`
- `src/postgres-expired-match-lease-recovery-store.ts`

They now preserve the original operation error while passing a rollback failure to `client.release(error)`, allowing node-postgres to discard the suspect client instead of returning it to the reusable pool. Normal successful rollback still releases the client normally.

A follow-up review found a second transaction path in `PostgresMatchmakingTicketStore.cancel()` that had not been updated by the initial change. It now uses the same discard-on-rollback-failure behavior.

Two isolated unit tests were added for cancellation: one verifies the original query error is preserved and the client is discarded when rollback fails; the other verifies a client is normally released after a successful rollback.

A broader transaction-client scan found the same rollback-failure release risk in additional paths. The handling was extended to:
- admission reservation creation and grant consumption;
- provider provisioning manual retry;
- server registration enqueue;
- matchmaking match allocation/worker failure transitions;
- capacity planning;
- account identity link/unlink;
- expired-match recovery cursor claiming.

Together with the earlier matchmaking ticket, match lifecycle, and per-match recovery changes, all identified transaction-owning store paths in this audit now pass a rollback failure to `client.release(error)` rather than silently returning the client to the pool.

The isolated fault-injection tests currently cover matchmaking cancellation only. The remaining stores still need equivalent tests, and real connection loss during COMMIT remains a separate ambiguity requiring idempotent reconciliation rather than an automatic retry.

CI passed for the earlier commit `b91e6c1`, before this wider set of edits. The current head still requires its own CI result.

## Required next work

1. Define a deployment-level connection budget from the planned API/worker replica counts and the PostgreSQL server's actual connection capacity.
2. Reserve connections for migrations, maintenance, monitoring, administrative access, and failover.
3. Decide whether PgBouncer or another pooling layer is required; test transaction-pooling compatibility with the application's advisory locks and transaction usage before adoption.
4. Introduce explicit, configurable query/lock/idle-transaction timeout policy only after identifying the longest legitimate operations and adding tests for timeout rollback and client release.
5. Add tests or deployment validation that reject a configured replica/pool combination exceeding the approved connection budget.
6. Measure pool wait time, active/idle counts, query latency, lock waits, and database saturation under staged load.

## Completion status

- Source inspection: complete for the listed API and worker pool constructors.
- Aggregate production connection budget: not defined.
- PgBouncer decision and compatibility tests: not done.
- Production connection saturation test: not done.
- No runtime code or production infrastructure was changed by this audit note.


## Additional rollback fault-injection coverage

Added isolated tests to `postgres-capacity-planner.test.ts` and `postgres-server-registration-store.test.ts`. Each suite now tests both:
- a normal rollback, where the client is released without an error;
- a failed rollback, where the original operation error is preserved and the client is released with the rollback error so node-postgres discards it.

These tests use deterministic fake pool clients. They verify application error handling and release semantics, not real TCP disconnects or PostgreSQL server crash behavior. CI for these new tests is pending.


## Match completion versus expired-lease recovery race

The existing PostgreSQL integration test in `postgres-expired-match-lease-recovery-store.test.ts` already runs `recoverExpired(10)` concurrently with a trusted server `completed` lifecycle event for the same expired match. It asserts that completion is rejected, recovery transitions the match to failed, all ten allocations and tickets are expired, reservations are reconciled, and no match result is written. This closes the previously noted integration-test gap for the expired-lease case.

The test is an integration scenario against PostgreSQL in CI, not a proof for every possible interleaving or network failure. The per-match advisory lock and shared lock order remain the mechanism under test.

Additional isolated fault-injection tests now cover match lifecycle rollback failure and successful rollback release behavior.


## Further transaction rollback fault-injection coverage

Added isolated fake-client tests for:
- admission grant consumption;
- account identity linking;
- provider provisioning manual dead-letter retry;
- expired-match recovery cursor claim.

Each area tests a failed rollback (the original operation error remains observable and `release(error)` is used) and a successful rollback (the client is released normally). These tests exercise the transaction error-handling paths deterministically; they do not simulate a real PostgreSQL socket failure.

The tests are intentionally scoped to early transactional query failures. They do not yet cover every explicit early-return rollback branch in admission and identity unlink/link, nor every recovery transaction branch. CI is required before treating these additions as verified.
