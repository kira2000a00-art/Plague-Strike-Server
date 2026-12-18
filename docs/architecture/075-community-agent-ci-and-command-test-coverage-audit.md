# Community Agent CI and Command Lifecycle Test-Coverage Audit

**Status:** Source/workflow audit only. No code or workflow changed.  
**Audited ref:** `fix/community-agent-owner-api`.  
**Related documents:** 073 Delivery Lease audit; 074 command state-transition matrix.  
**CI observation:** Server Directory CI run #2542 for commit `5d1d24719e42c3f3364dc1d747316038234a0dfa` completed with conclusion `failure`; job log retrieval returned GitHub `404 BlobNotFound`. Failure cause is unknown.

## 1. CI workflow facts

Workflow: `.github/workflows/ci.yml`, name `Server Directory CI`.

- Push triggers include `fix/community-agent-owner-api`.
- Pull request triggers include `main` and several integration/feature branches. Pull requests targeting `main` are covered; the working branch itself is not listed as a PR base (base-branch filters do not select the source branch).
- Runner: `ubuntu-latest`.
- PostgreSQL service: `postgres:19`, with health check.
- Workflow exports `DATABASE_URL` for the PostgreSQL service.
- Node.js: 22.
- Locked install: `npm ci`.
- Checks: systemd unit syntax/path validation; PostgreSQL major version assertion (19); deployment/release-switch scripts; TypeScript typecheck; production build; `npm test`.
- `npm test` maps to `tsx --test src/*.test.ts`, so all matching test files are selected by the script.
- A later step backs up the disposable CI database, verifies the checksum, restores into a second disposable database, and checks migration/account tables.

The workflow explicitly provides `DATABASE_URL`; therefore the PostgreSQL-backed Community Agent test's `skip: !databaseUrl` condition should not skip in this workflow if the service and job environment initialize successfully. This is a workflow/source conclusion, not proof that the latest run reached that test.

## 2. Existing Community Agent test coverage

### HTTP handler unit tests

`src/community-agent-http-handler.test.ts` covers:
- enrollment requires client-generated credential and idempotency key;
- first enrollment and identical retry response behavior;
- enrollment idempotency conflict and superseded credential error mapping.

`src/community-server-owner-http-handler.test.ts` covers:
- owner command queue response and validated parameters;
- idempotent existing command response mapping;
- invalid parameters and disabled `server.update`;
- authentication and cookie CSRF rejection;
- account/client rate limiting;
- ownership and idempotency conflict mapping;
- owner list/detail scoping and list limit validation;
- credential revoke/rotate route input contract;
- malformed rotation input and fallback account-scoped throttling.

These are handler-level tests using stub stores; they do not establish PostgreSQL transaction behavior.

### PostgreSQL integration test

`src/postgres-community-agent-owner.test.ts` contains one large database-backed test. It creates a temporary schema and applies migrations 055, 056, 067, 068 and 069 from the working branch, then tests:

- enrollment idempotency and conflict behavior;
- enrollment retry after simulated lost COMMIT acknowledgement;
- concurrent enrollment with the same idempotency key;
- one-time pairing challenge behavior under competing keys;
- append-only enrollment and audit protections;
- owner list/detail isolation;
- owner command creation and cross-account ownership rejection;
- credential rotation idempotency/conflict/superseded behavior;
- queued-command cancellation on rotation;
- poll delivery of a queued command;
- ACK racing credential revoke;
- credential revocation and post-revocation rejection;
- concurrent credential rotations;
- ACK-to-running result racing credential revoke;
- audit event counts for credential changes and command cancellation.

The test is guarded by `skip: !DATABASE_URL`. The CI workflow supplies this variable, but actual execution in run #2542 is not confirmed because job logs are unavailable.

## 3. Command lifecycle coverage gaps

The inspected tests do **not** currently establish the full state-transition matrix:

| Scenario | Existing coverage | Gap |
|---|---|---|
| Owner creates queued command | Yes | No direct assertion of exact `command.queued` audit row in the shown integration flow |
| Same owner-command idempotency key, same payload | Handler response stub only | No PostgreSQL same-key/same-payload test located in the inspected integration test |
| Same key, different payload conflict | Not located | Add database test |
| queued → delivered | Yes, one poll path | No ordering, concurrent poller or duplicate-poll assertions |
| delivered → accepted | Yes, in the result/revoke scenario | No isolated transition assertion and no duplicate ACK assertion |
| delivered → rejected | Not located | Add rejection path and audit assertion |
| accepted → running | Yes, immediately before a revoke race | No standalone persisted-state/timestamp/audit assertion |
| accepted → succeeded | Not located | Add direct success path |
| accepted → failed | Not located | Add direct failure path |
| running → succeeded/failed | Not located | Add both terminal result paths |
| Illegal transitions | Not located | Add conflict and no-mutation assertions |
| Duplicate result | Not located | Add idempotency assertion |
| queued expiry | Not located | Add deterministic expiry test |
| delivered/accepted/running expiry | Not located | Add deterministic expiry tests |
| Expiry audit | Not located | Current source does not write a dedicated expiry audit event |
| Process generation replacement with active command | Heartbeat generation update source exists | No command recovery/reconciliation test |
| Old-generation ACK/result rejected | Not located in DB test | Add generation-fencing assertions |
| New generation cannot complete old-generation command | Not located | Add explicit test for current stuck-state behavior, then desired recovery behavior |
| Delivery lease / lost poll response / redelivery | Not covered on current branch | Feature is absent; test only after deliberate port |
| Revoke/rotate vs ACK/result races | Partial | Tests permit either race winner but should assert final command status and exactly one coherent audit outcome |
| Revoke/rotate cancellation classifications | Event count only | Assert `not_started` for queued and `execution_unknown` for delivered/accepted/running individually |

## 4. CI failure evidence boundary

For commit `5d1d247...`, GitHub reports:
- workflow: Server Directory CI;
- run number: 2542;
- run conclusion: failure;
- job: `verify`, conclusion: failure.

The job-log endpoint returned `404 BlobNotFound`. The available evidence does not identify the failed step. Do not attribute the failure to the new Markdown document, TypeScript, PostgreSQL, or a test until usable logs or a reproducible run identify the cause.

The CI workflow has not been modified or rerun as part of this audit.

## 5. Recommended remediation order

1. Recover or reproduce the CI failure first; record the exact failed step and logs. Do not weaken CI checks to obtain a green run.
2. Split the large PostgreSQL integration test into focused test cases or helper-driven scenarios so failures identify the violated invariant.
3. Add missing direct command transition tests: rejected, running, succeeded, failed, duplicate ACK/result, illegal transitions and persisted timestamps.
4. Add deterministic expiry tests using controlled database timestamps or explicitly shortened expiry values; avoid sleeps.
5. Add process-generation restart tests that demonstrate the current accepted/running recovery gap.
6. Design and implement expiry/recovery audit semantics and worker only after lifecycle policy and installation-scoped Agent protocol are agreed.
7. Add lease/redelivery tests only after durable Agent command journal and idempotent executor contract are designed.
8. Add race tests asserting final command status, audit classification, no duplicate events, no deadlocks and correct lease clearing once leases exist.

## 6. Explicit non-claims

This audit does not claim that CI passed, that the database integration test ran in run #2542, or that any command lifecycle behavior was executed against a live VPS. No code, migration, workflow, database, or production service was changed.
