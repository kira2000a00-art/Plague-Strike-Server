# Audit 104 — Community Agent Command Ordering, Concurrency, Parallel Polling & Race Conditions

**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Reviewed branch:** `fix/community-agent-owner-api`  
**Scope:** source and migration review of the current v1 Community Agent command control plane.  
**Change class:** documentation-only audit. No application code, SQL, migrations, tests, CI configuration, database, or deployment was changed.

## 1. Executive result

The current implementation has a useful per-child serialization mechanism: command creation, polling, heartbeat generation changes, ACK/result processing, and credential revoke/rotation acquire the `community_servers` row lock before mutating command or credential state. This creates a common serialization point for operations targeting the same Community Server, and the inspected credential paths recheck the credential after obtaining that lock.

However, this is **not a complete command-ordering or delivery guarantee**:

- Polling returns at most one command per request and orders eligible queued rows by `created_at ASC`; there is no durable per-server enqueue sequence or deterministic tie-breaker.
- The server-row lock serializes polls for one child. `SKIP LOCKED` therefore does not provide parallel command claiming for the same child in the current flow; it is largely redundant for that same-child path, although it remains relevant if the locking design changes.
- A partial unique index permits only one active lifecycle command per child for `server.start`, `server.stop`, `server.restart`, and `server.update`. A second different-key lifecycle command may therefore fail at INSERT with a database uniqueness error rather than return a documented domain-level conflict.
- The current PostgreSQL integration test exercises selected credential and revoke/result races, but does not exercise concurrent polls, same-key command creation, distinct-key lifecycle command contention, FIFO ties, or heartbeat-versus-poll generation races.
- Existing expiry handling in ACK/result has a separate transaction rollback defect already identified in Audit 101; it remains directly relevant to race/transition correctness.

**Assessment:** the source shows per-child transaction serialization, not strict FIFO, parallel same-child polling, exactly-once execution, or a fully specified concurrency contract. PostgreSQL 19 concurrency tests are required before claiming those properties.

## 2. Reviewed source and schema

Reviewed:

- `src/postgres-community-agent-store.ts`
- `src/postgres-community-agent-owner.test.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/067_community_agent_owner_command_rate_limit.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`

The current test applies migrations 055, 056, 067, 068, and 069 in an isolated PostgreSQL schema. The test is skipped when `DATABASE_URL` is absent. This audit inspected the test source; it did not execute it.

## 3. Locking and serialization map

| Operation | Observed lock / ordering | Consequence |
|---|---|---|
| Owner command creation | Transaction; owned `community_servers` row `FOR UPDATE`; then idempotency lookup, command INSERT and audit INSERT | Same-child command creators serialize on the server row. |
| Agent poll | Transaction; server row `FOR UPDATE OF server`; credential recheck; generation check; queued command selection and transition | Same-child polls serialize before selecting a command. |
| Heartbeat | Transaction; server row `FOR UPDATE OF server`; credential recheck; generation history and server update | Heartbeat generation change serializes against poll and command transitions. |
| ACK | Server row lock first; credential check; command expiry/update and command row lock | Same-child ACK serializes with revoke/rotate and other locked operations. |
| Result | Server row lock first; credential check; command expiry/update and command row lock | Same-child result serializes with revoke/rotate and other locked operations. |
| Credential revoke | Server row `FOR UPDATE`; credential update; active command rows `FOR UPDATE`; cancellation and audit | Revocation and cancellation are committed atomically in the transaction. |
| Credential rotation | Server row `FOR UPDATE`; idempotency lookup; old credential revoke; active command cancellation; new credential insert and audit | Rotations for one child serialize; the unique active-credential index is additional protection. |

The reviewed paths generally follow **child server row first, then credential/command rows**. ACK and result comments explicitly document this lock order. This is a useful invariant to preserve. Future parent Installation locking must define a coordinated parent-first order and migrate every path consistently; introducing mixed parent/child order can create deadlocks.

The server row is a coarse-grained mutex per Community Server. It limits contention and parallelism for a busy child, but makes same-child lifecycle decisions easier to serialize.

## 4. Command enqueue and idempotency

### 4.1 Same-child enqueue serialization

`createOwnerCommand` starts a transaction and locks the owned, non-revoked server row before looking up `(community_server_id, idempotency_key)`. If an existing key is found, it compares operation and serialized parameters and returns `existing` or `conflict`. Otherwise it inserts a command and an audit event before commit.

Because the server row is locked first, two concurrent requests for the same child cannot both pass the lookup concurrently through this code path. The unique constraint `UNIQUE (community_server_id, idempotency_key)` in migration 055 provides database-level defense in depth.

**Not yet demonstrated by the test source:** concurrent same-key requests with equal payload; concurrent same-key requests with different payload; lost COMMIT acknowledgement followed by retry for owner command creation. The enrollment lost-commit test does not prove owner-command behavior.

### 4.2 Distinct idempotency keys and active lifecycle constraint

Migration 055 creates `community_server_one_active_lifecycle_command_idx`, a partial unique index on `community_server_id` while status is `delivered`, `accepted`, or `running` and operation is one of the four lifecycle operations.

This prevents two active lifecycle commands from coexisting for one child, including across concurrent transactions. It does **not** define a clean API response for contention: two different-key owner commands can each pass the idempotency lookup under serial locking, but the later INSERT may hit the partial unique index if the first command remains active. The source does not translate that specific constraint violation into a stable `busy/conflict` result in `createOwnerCommand`.

The index excludes `queued`. Multiple lifecycle commands can accumulate in the queue. Polling may deliver the first, then the next poll may encounter the next queued command while the first remains active; the unique index will prevent transition only if a corresponding constraint is checked by the write. The poll path changes status to `delivered` and throws if the UPDATE affects no row, but does not catch and map a unique-index violation to a protocol-level “another lifecycle command is active” outcome. This deserves a targeted test and an explicit policy.

The `server.status.refresh` operation is not part of the lifecycle partial unique index.

## 5. Poll ordering and parallel polling

The poll query selects one eligible row:

```sql
WHERE community_server_id = $1
  AND status = 'queued'
  AND expires_at > clock_timestamp()
ORDER BY created_at ASC
LIMIT 1
FOR UPDATE SKIP LOCKED
```

The transaction then updates that row from `queued` to `delivered`, stores `delivered_at` and `delivered_process_generation`, commits, and only then returns the command DTO.

Observed guarantees:

1. One command is returned per poll request.
2. Expired queued commands are marked expired before selection.
3. Eligible commands are selected by ascending `created_at`.
4. The server row lock serializes polls for the same child before the queue query.
5. Across different child servers, independent server-row locks permit independent progress.

Limitations:

- There is no `ORDER BY created_at, command_id` or explicit enqueue ordinal. Equal `created_at` values have no guaranteed relative order.
- `created_at` is a timestamp, not a per-server sequence. It is not a robust strict-FIFO token.
- Since same-child poll transactions first contend on the same server row, they do not concurrently claim different queued rows. `SKIP LOCKED` does not make the current same-child poll path parallel.
- A strict ordering contract must define whether it means request-arrival order, transaction-commit order, or durable enqueue order. The current implementation only approximates enqueue order by timestamp.
- There is no lease/redelivery mechanism in the current branch; a committed `delivered` state is not automatically made pollable again after a lost response. See Audit 103.

**Recommendation:** if strict per-child FIFO is required, add a durable monotonic per-server command ordinal allocated under the existing server lock (or another rigorously serialized allocator), index by `(community_server_id, enqueue_ordinal)`, and make that ordering contract explicit. A UUID tie-breaker would make ordering deterministic but would not represent actual enqueue order.

## 6. Race analysis

### 6.1 Poll versus heartbeat generation change

Both paths lock the same server row.

- If heartbeat commits first, the poll sees the new current generation; a poll using the old generation returns `stale_generation`.
- If poll commits first, it can deliver a command bound to the old generation immediately before heartbeat retires it. Subsequent ACK/result requests from the old generation are rejected because the server's current generation no longer matches.

This is a valid fencing model for database requests, but a delivered command can become execution-uncertain at the Agent boundary. Database fencing cannot prove that an old process did not already perform an external side effect.

### 6.2 Poll versus credential revoke/rotation

Both paths serialize on the server row and the poll rechecks credential activity after obtaining the lock.

- If revoke/rotation commits first, a later poll with the old credential is denied.
- If poll commits first, the command may be delivered; revoke/rotation then cancels active commands and records `execution_unknown` for non-queued commands in the audit event outcome.

This is a clear database serialization point. It does not establish that the Agent did not execute a command already received.

### 6.3 ACK/result versus credential revoke/rotation

ACK and result lock the server before checking the credential and command. Revoke/rotation also locks the server before changing credentials and cancelling commands.

The race therefore resolves in one of two serial orders: ACK/result commits first, or credential change commits first and the old credential is rejected. The integration test includes selected ACK-versus-revoke and result-versus-revoke concurrent calls and accepts either valid serialized outcome, then checks cancellation.

Coverage remains incomplete for all permutations, including rotation versus ACK, rotation versus result, concurrent ACKs, concurrent terminal results, and retry after an ambiguous commit.

### 6.4 Concurrent owner command creation

Same-child calls serialize on the server lock. Same-key retries should converge on the existing row; different keys are distinct commands and are constrained by the active lifecycle partial unique index only after a command enters an active state.

The test source does not currently exercise these command-creation races. Add assertions for one durable row per idempotency key, stable replay outcome, and a documented response when a second lifecycle command conflicts with an active one.

### 6.5 ACK/result duplicate semantics

The source returns `duplicate` when the stored status already equals the requested next state. It does not compare the repeated ACK reason code or repeated result code/message against the originally stored payload before returning duplicate. Thus the current contract is status-level idempotency, not exact-payload idempotency. The API contract should explicitly choose one behavior and test conflicting duplicate payloads.

### 6.6 Expiry transition rollback

ACK and result first update an overdue command to `expired`, then select it. If the selected row is expired, later logic rejects it and rolls back the transaction. That rollback also undoes the expiry UPDATE. This concrete defect is documented in Audit 101 and remains open; late ACK/result attempts can leave the prior status in place instead of persisting expiry.

Fixing it requires separating durable expiry processing from the rejected ACK/result transaction, or committing the expiry transition while returning the appropriate conflict/not-found outcome. Preserve the server-first lock order and append an audit event for the terminal transition.

## 7. Existing test coverage and missing PostgreSQL 19 cases

The inspected integration test applies the Community Agent migrations in a temporary schema and is gated by `DATABASE_URL`. It covers enrollment idempotency/concurrency, credential rotation/revoke, and selected ACK/result races with revoke. It does **not** currently prove the full command concurrency contract.

Required PostgreSQL 19 integration cases:

1. **Same idempotency key:** launch many concurrent owner-command creates with identical payload; assert one command row, one enqueue audit event, and all successful retries return the same command ID.
2. **Idempotency conflict:** race same key with different operation/parameters; assert one committed request wins and every other caller gets a deterministic conflict, not an unhandled uniqueness error.
3. **Distinct lifecycle keys:** concurrently enqueue different lifecycle commands for one child; assert the documented queue policy and stable API outcome.
4. **Active lifecycle contention:** deliver one lifecycle command, then poll with another queued lifecycle command; assert no second active lifecycle command and a deterministic non-500 response.
5. **Parallel polls:** synchronize multiple poll transactions against one child with multiple queued commands; assert no duplicate delivery, at most one response per request, and behavior consistent with the chosen serialization design.
6. **FIFO:** enqueue commands in a controlled order, including same-timestamp fixtures if feasible; assert strict ordinal order if an ordinal is introduced.
7. **Cross-child parallelism:** block one child transaction and prove a different child can poll independently.
8. **Poll versus heartbeat:** force both lock orders; verify old-generation fencing and command execution-unknown handling.
9. **Poll versus revoke/rotation:** force both lock orders and verify no poll succeeds after revocation commit.
10. **ACK/result versus revoke/rotation:** cover both lock orders for ACK and result, and verify terminal state plus audit outcome.
11. **Concurrent ACK/result duplicates:** identical retries and changed reason/result payloads must follow the documented idempotency policy.
12. **Expiry:** late ACK/result must persist expiry and audit even when the request is rejected.
13. **Ambiguous commit:** simulate a lost COMMIT acknowledgement for command create, poll, ACK, result, revoke and rotation; retries must converge without duplicate side effects or accidental reactivation.
14. **Deadlock/lock timeout:** exercise all same-child paths together and capture SQLSTATE/deadlock behavior; ensure no path introduces command-first then server-lock inversion.

Use barriers/latches rather than timing sleeps so race outcomes are reproducible. Run against PostgreSQL 19, not mocks alone.

## 8. Required design decisions before implementation

- Decide whether the product requires strict per-child FIFO or only best-effort timestamp order.
- Decide whether multiple queued lifecycle commands are permitted and whether a busy command is rejected at enqueue time or waits in a serialized queue.
- Define a stable domain error for active lifecycle contention; do not expose raw PostgreSQL constraint names as the public API.
- Decide whether ACK/result idempotency is status-only or exact-payload.
- Define explicit handling for delivered commands when process generation changes or credentials are revoked.
- Preserve one global lock hierarchy when introducing parent Installation records; all operations must acquire parent then child then credential/command in a consistent order.
- Do not claim exactly-once execution. The practical target remains durable command identity, at-least-once delivery when lease/redelivery is implemented, local durable journaling, idempotent desired-state reconciliation, and explicit `execution_unknown` outcomes for uncertain side effects.

## 9. Acceptance criteria

This audit is closed only when:

- The ordering contract is explicit and represented by durable ordering data if strict FIFO is required.
- Same-child command creation, polling, ACK/result, heartbeat and credential changes have a documented lock order.
- Active lifecycle contention returns a stable domain result.
- Concurrent same-key and distinct-key creation tests pass on PostgreSQL 19.
- Parallel poll tests prove no duplicate claim and expected throughput/serialization.
- Generation and credential races are tested in both lock orders.
- Expiry transitions persist even when late ACK/result requests are rejected.
- Ambiguous commit retries converge safely.
- Test results, CI runs and database version are recorded as observed evidence, not inferred from source.

## 10. Verification boundary

This is a source/schema/test-design audit only. The repository files and SQL definitions were inspected on the named branch. No PostgreSQL instance was queried; no test, typecheck, build, CI workflow, load test, deadlock test, runtime scenario, security test, or deployment was executed by this audit. The current test file's conditional skip means its presence is not evidence that it ran.

No source code, migration, test, CI configuration, database state, or deployment was changed by this audit.
