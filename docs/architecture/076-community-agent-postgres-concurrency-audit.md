# Community Agent PostgreSQL Concurrency Audit

**Status:** Source-level transaction and lock-order audit; design findings only.  
**Audited ref:** `fix/community-agent-owner-api`.  
**Primary source:** `src/postgres-community-agent-store.ts` (reviewed blob `8c001baaecf29950645c469c47c6ff877e393ef4`).  
**Related tests:** `src/postgres-community-agent-owner.test.ts` (reviewed blob `e8546ca2bba7d6e806abab7411a07e397e12f2b2`).  
**Execution boundary:** No local tests, SQL experiments, migrations, or database operations were run.

## 1. Executive result

The current Store uses the `community_servers` row as the per-server serialization point for most command/Agent lifecycle transactions. Poll, heartbeat, ACK, result, owner command creation, revoke, and rotate acquire that server row before mutating or locking command rows. Credential-sensitive Agent paths recheck the credential after acquiring the server lock.

This common ordering substantially reduces same-server race windows and avoids the obvious command-then-server inversion in the inspected methods. It also serializes all those operations for one server, so `FOR UPDATE SKIP LOCKED` in poll does not provide parallel same-server poll throughput: concurrent poll transactions first contend on the server row.

This is a source review, not proof that no deadlock is possible across every database trigger, foreign key, maintenance path, future worker, or uninspected query.

## 2. Observed lock order

The intended order visible in the inspected methods is:

`community_servers` row → credential row(s), where needed → command row(s) → audit insert.

Examples:
- `heartbeat`: locks server; rechecks credential; updates process-generation and server state.
- `pollCommand`: locks server; rechecks credential; expires queued rows; selects/updates a command.
- `acknowledgeCommand`: locks server; checks active credential; expires addressed command; locks/updates command.
- `reportCommandResult`: locks server; checks active credential; expires addressed command; locks/updates command.
- `createOwnerCommand`: locks owner-scoped server; checks idempotency; inserts command and audit event.
- `revokeOwnedAgentCredential` / `rotateOwnedAgentCredential`: lock owner-scoped server; update credentials; call cancellation helper; write audit.
- `cancelCommandsForCredentialChange`: called while caller holds server lock; selects active commands `FOR UPDATE`, updates them to cancelled, then writes per-command audit events.

The cancellation helper does not itself lock the server, so its correctness depends on callers preserving the parent-server lock contract. The inspected revoke and rotate callers do so.

## 3. Race matrix

| Race | Source-level serialization | Assessment |
|---|---|---|
| Poll vs Poll, same server | Both lock server first | Serialized; one poll request at a time per server |
| Poll vs Revoke/Rotate | Same server lock; poll rechecks credential | A request that loses the lock race sees revoked credential and does not deliver |
| ACK vs Revoke/Rotate | Same server lock; ACK checks active credential | One transaction wins; the later operation observes the committed state |
| Result vs Revoke/Rotate | Same server lock; result checks active credential | One transaction wins; cancellation may classify in-flight work as execution unknown |
| Heartbeat vs Heartbeat | Same server lock; sequence/generation checked while locked | Serial updates; new generation retires prior active generation |
| Heartbeat vs Poll | Same server lock | Serialized, including process-generation replacement vs poll |
| Expiry vs ACK/Result | Same server lock; expiry update occurs before addressed command lookup | Serialized; expiry can commit as a side effect of an ACK/result request |
| Owner command creation vs Poll | Owner creation locks server; poll locks same server | Queue insert and delivery are serialized |
| Multiple owner commands, same server | Same server lock | Idempotency lookup and insert serialized per server |
| Revoke vs Rotate | Both lock server | Serialized; exact winner depends on acquisition order |
| Different servers | Different parent rows | No application-level same-server lock contention expected; shared indexes/constraints can still contend |

## 4. Important performance and correctness boundaries

### 4.1 Poll serialization and SKIP LOCKED

Poll locks the server row before selecting a command with `LIMIT 1 FOR UPDATE SKIP LOCKED`. A second poll for the same server waits at the server lock; after the first transaction commits it sees the next eligible command. Thus SKIP LOCKED is not currently a same-server parallel-consumer mechanism. It may still protect command selection against other code paths that lock command rows independently, but the reviewed normal poll path is serialized at the parent row.

Do not remove the server lock or change to command-first locking merely to increase throughput. Any optimization must preserve revoke/rotate fencing and the global lock order. A future queue design could use a separate per-server poll lease/claim protocol, but that is a new concurrency contract requiring proof and tests.

### 4.2 Credential authentication update

`authenticateAgent` performs a single-statement credential `UPDATE ... FROM community_servers` to set `last_used_at`, without explicitly locking the server first. In the inspected flow it does not subsequently acquire a server lock in the same transaction, so no direct lock cycle was established from this method alone. It can nevertheless contend with credential revoke/rotation updates. Preserve this distinction in any future auth refactor.

### 4.3 Cancellation helper lock scope

The helper selects all active command rows for one server `FOR UPDATE` without an explicit `ORDER BY`. The parent server lock serializes the inspected callers for that server, so competing cancellation calls cannot independently acquire overlapping command sets through these paths. If a future worker or another writer locks command rows without first locking the parent server, this assumption breaks and a deadlock cycle becomes possible. Require every new writer/worker to follow the parent-first order, or document and test a deliberate alternative.

### 4.4 Expiry side effects

Poll expires all overdue queued commands for its server. ACK and result expire the addressed delivered/accepted/running command before the generation-filtered lookup. This means an ACK/result request can perform an expiry transition and then return not-found/conflict because the process generation no longer matches. Tests should assert both the response and persisted side effect. Expiry currently has no dedicated audit insert in these paths.

### 4.5 Worker design cannot be bolted on command-first

A future multi-replica expiry worker must not claim command rows first and then acquire server locks. That would invert the established order against poll/ACK/result/revoke/rotate. The previously recorded design direction—claim bounded server rows first, then inspect/lock their commands—remains the safer starting point, but needs transaction-level proof and PostgreSQL concurrency tests.

## 5. Test gaps

The existing broad PostgreSQL integration test includes selected ACK-vs-revoke and result-vs-revoke races, but the inspected source does not establish dedicated tests for:
- poll vs poll on one server, including no duplicate delivery and deterministic ordering;
- poll vs credential rotation and revoke with both forced lock acquisition orders;
- heartbeat generation replacement racing poll, ACK, and result;
- expiry racing ACK/result and verifying the committed expiry side effect;
- concurrent owner command creation with same and different idempotency keys;
- multiple-server concurrency to confirm unrelated servers progress independently;
- cancellation helper vs every future worker path;
- explicit deadlock/serialization retry policy and bounded retry behavior;
- lock timeout, statement timeout, and pool exhaustion behavior under contention.

Race tests should use independent PostgreSQL connections and explicit barriers, not rely only on Promise scheduling. Each test should assert final command state, credential state, audit rows, and which operation returned each outcome. A test that accepts either winner must still assert exactly one coherent persisted outcome.

## 6. Required design decisions before implementation

1. Keep the server-first lock order as the current baseline.
2. Decide whether per-server poll serialization is acceptable for the first release. If not, design a separate claim protocol before changing locks.
3. Define SQLSTATE handling for deadlock (`40P01`) and serialization failure (`40001`): retry only complete idempotent transactions, with bounded attempts and jitter; never blindly retry a side effect whose commit outcome is unknown.
4. Define lock_timeout and statement_timeout budgets for Agent and owner requests.
5. Design the expiry worker around bounded server-first batches and prove it against all current writers.
6. Add focused PostgreSQL integration tests with deterministic barriers before enabling a new worker or lease schema.

## 7. Evidence boundary

Reviewed source methods: `heartbeat`, `pollCommand`, `acknowledgeCommand`, `reportCommandResult`, `createOwnerCommand`, `cancelCommandsForCredentialChange`, `revokeOwnedAgentCredential`, and `rotateOwnedAgentCredential`.

No runtime code, workflow, migration, schema, or database was changed. No local or CI test result is claimed by this audit. Trigger behavior, complete database privileges, production isolation levels/settings, and uninspected repository writers remain outside this source-only review.
